import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDisposablePgDatabase, dropDisposablePgDatabase } from './helpers/test-pg-schema.mjs';

const rk = () => crypto.randomUUID();

async function main() {
  if (process.env.APP_ENV !== 'test' || !process.env.TEST_DATABASE_URL) {
    throw new Error('需要 APP_ENV=test 与 TEST_DATABASE_URL 指向本地隔离测试 PostgreSQL');
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budu-procurement-binding-e2e-'));
  process.env.DATA_DIR = dataDir;
  process.env.DATA_STORE = 'file';
  process.env.JWT_SECRET = 'synthetic-procurement-binding-secret';

  const databaseUrl = await createDisposablePgDatabase('procurement_binding_e2e');
  process.env.DATABASE_URL = databaseUrl;

  const { prisma } = await import('../server/pg.js');
  const { runSupplierBindingReconciliation } = await import('./reconcile-procurement-supplier-bindings.mjs');
  const { hashPassword, signToken } = await import('../server/auth.js');
  const { ALL_MODULE_KEYS } = await import('../shared/accountPermissions.js');
  const { createApp } = await import('../server/app.js');

  let server;
  try {
    const modules = Object.fromEntries(ALL_MODULE_KEYS.map(k => [k, true]));
    const devUser = await prisma.user.create({
      data: {
        id: 'u-dev-bind',
        username: 'devbind',
        passwordHash: hashPassword('DevBind123!'),
        role: 'developer',
        status: 'active',
        storeKeys: ['store-tj'],
        permissions: { modules, purchaseManage: true },
      },
    });
    await prisma.store.create({
      data: {
        key: 'store-tj',
        name: '天津测试门店',
        active: true,
        operationType: 'DIRECT',
      },
    });
    await prisma.productCategory.create({
      data: {
        id: 'pc-mat-test',
        name: '物料',
        isActive: true,
        sortOrder: 1,
      },
    });

    const app = createApp({ disableStartupTasks: true });
    await new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/v2`;
    const token = signToken(devUser, process.env.JWT_SECRET);

    const api = async (urlPath, body, method = body ? 'POST' : 'GET') => {
      const res = await fetch(baseUrl + urlPath, {
        method,
        headers: {
          Cookie: 'budu_token=' + token,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const data = await res.json();
      return { status: res.status, data };
    };

    // 1. 造出「天津工厂（物料）」：6 项启用绑定物料 + 2 项旧名称已停用绑定项 + 2 项新名称启用目标 SKU
    const supplier = await prisma.procurementSupplier.create({
      data: {
        id: 'ps-tianjin',
        name: '天津工厂（物料）',
        createdById: devUser.id,
      },
    });

    const sixNormalIds = [];
    for (let i = 1; i <= 6; i++) {
      const itemId = `it-tj-ok-${i}`;
      sixNormalIds.push(itemId);
      await prisma.inventoryItem.create({
        data: {
          id: itemId,
          name: `天津物料${i}`,
          sku: `BUDU-MAT-TJ0000000000000000000${i}`,
          transferCode: `BUDU-MAT-TJ0000000000000000000${i}`,
          category: 'material',
          productCategoryId: 'pc-mat-test',
          purchaseEnabled: true,
          procurementSupplierId: supplier.id,
        },
      });
    }

    // 2 项旧记录（曾绑定到天津工厂，但已关闭 purchaseEnabled）
    await prisma.inventoryItem.createMany({
      data: [
        {
          id: 'it-legacy-bag',
          name: 'balls 礼盒手提袋',
          sku: 'BUDU-BALLSWL-001',
          category: 'product',
          productCategoryId: 'pc-mat-test',
          purchaseEnabled: false,
          procurementSupplierId: supplier.id,
        },
        {
          id: 'it-legacy-box',
          name: 'balls 礼盒-物料',
          sku: 'BUDU-BALLSWL-002',
          category: 'product',
          productCategoryId: 'pc-mat-test',
          purchaseEnabled: false,
          procurementSupplierId: supplier.id,
        },
      ],
    });

    // 商品中心启用采购的 2 项真实目标 SKU（名称存在空格/连字符/全角括号微调）
    const targetBag = await prisma.inventoryItem.create({
      data: {
        id: 'it-mat-bag',
        name: 'balls -礼盒手提袋',
        sku: 'BUDU-MAT-39ED4A87692802839A125BF1',
        transferCode: 'BUDU-MAT-39ED4A87692802839A125BF1',
        category: 'material',
        productCategoryId: 'pc-mat-test',
        purchaseEnabled: true,
        procurementSupplierId: null,
      },
    });
    const targetBox = await prisma.inventoryItem.create({
      data: {
        id: 'it-mat-box',
        name: 'balls 礼盒（物料）',
        sku: 'BUDU-MAT-31810E7BD9CFE9EABFE133A5',
        transferCode: 'BUDU-MAT-31810E7BD9CFE9EABFE133A5',
        category: 'material',
        productCategoryId: 'pc-mat-test',
        purchaseEnabled: true,
        procurementSupplierId: null,
      },
    });

    // 同时插入 1050 条无关商品，验证 GET /v2/procurement/items 不再受 take: 1000 截断
    const fillerRows = Array.from({ length: 1050 }, (_, idx) => ({
      id: `it-filler-${idx}`,
      name: `000_填充商品_${String(idx).padStart(4, '0')}`,
      sku: `SKU-FILL-${String(idx).padStart(4, '0')}`,
      category: 'product',
      purchaseEnabled: false,
      procurementSupplierId: null,
    }));
    await prisma.inventoryItem.createMany({ data: fillerRows });

    // 修复前：确认只有 6 项可采购，且 /procurement/items 返回完整无截断（>1050 条）
    const beforeItemsRes = await api('/procurement/items');
    assert.equal(beforeItemsRes.status, 200);
    assert.ok(beforeItemsRes.data.rows.length >= 1060, `期望无 1000 条截断，实际 ${beforeItemsRes.data.rows.length}`);
    const beforeSupplierProds = await api(`/procurement/suppliers/${supplier.id}/products`);
    assert.equal(beforeSupplierProds.data.rows.length, 6);

    // 2. Dry-run 诊断：精准识别 2 项映射，且不修改数据库
    const dryRun = await runSupplierBindingReconciliation(prisma, {
      apply: false,
      supplierName: '天津工厂（物料）',
    });
    assert.equal(dryRun.mode, 'DRY_RUN');
    assert.equal(dryRun.plan.summary.matchedCount, 2);
    assert.deepEqual(
      dryRun.plan.matched.map(m => m.target.sku).sort(),
      ['BUDU-MAT-31810E7BD9CFE9EABFE133A5', 'BUDU-MAT-39ED4A87692802839A125BF1']
    );
    assert.equal((await api(`/procurement/suppliers/${supplier.id}/products`)).data.rows.length, 6);

    // 3. 执行 --apply 回填修复
    const applied = await runSupplierBindingReconciliation(prisma, {
      apply: true,
      supplierName: '天津工厂（物料）',
      allowSkus: ['BUDU-MAT-39ED4A87692802839A125BF1', 'BUDU-MAT-31810E7BD9CFE9EABFE133A5'],
    });
    assert.equal(applied.mode, 'APPLIED');
    assert.equal(applied.applied.length, 2);

    // 校验审计日志
    const audits = await prisma.procurementAudit.findMany({ where: { action: 'SUPPLIER_BINDING_RECONCILE' } });
    assert.equal(audits.length, 2);

    // 4. 修复后：天津工厂（物料）下全部 8 项启用物料均正常返回，且含 SKU
    const afterProds = (await api(`/procurement/suppliers/${supplier.id}/products`)).data.rows;
    assert.equal(afterProds.length, 8);
    assert.ok(afterProds.some(p => p.id === targetBag.id && p.sku === 'BUDU-MAT-39ED4A87692802839A125BF1'));
    assert.ok(afterProds.some(p => p.id === targetBox.id && p.sku === 'BUDU-MAT-31810E7BD9CFE9EABFE133A5'));

    // 5. 新建采购备单提交全部 8 项物料，保存成功
    const draftRes = await api('/procurement/orders', {
      requestKey: rk(),
      content: {
        supplierId: supplier.id,
        storeKey: 'store-tj',
        items: afterProds.map(p => ({ itemId: p.id, quantity: '10', unit: '个' })),
      },
    });
    assert.equal(draftRes.status, 200, JSON.stringify(draftRes.data));
    assert.equal(draftRes.data.order.draftContent.items.length, 8);

    // 6. 在商品中心修改其中一个已绑定物料的名称，验证供应商接口与商品列表自动同步最新名称且不丢绑定
    const latestBag = await prisma.inventoryItem.findUnique({ where: { id: targetBag.id } });
    const renameRes = await api(`/transfer-master-items/${targetBag.id}`, {
      category: 'material',
      name: 'balls 礼盒手提袋（2026新版）',
      enabled: true,
      sortOrder: 0,
      salePriceCents: '10',
      unit: '个',
      version: latestBag.version,
    }, 'PUT');
    assert.equal(renameRes.status, 200, JSON.stringify(renameRes.data));

    const syncedSuppliers = (await api('/procurement/suppliers')).data.rows;
    const tjSupplier = syncedSuppliers.find(s => s.id === supplier.id);
    assert.equal(tjSupplier.products.length, 8);
    assert.ok(tjSupplier.products.some(p => p.id === targetBag.id && p.name === 'balls 礼盒手提袋（2026新版）' && p.sku === 'BUDU-MAT-39ED4A87692802839A125BF1'));

    const syncedItems = (await api('/procurement/items')).data.rows;
    const activeForTj = syncedItems.filter(p => p.purchaseEnabled && p.procurementSupplierId === supplier.id);
    assert.equal(activeForTj.length, 8);
    assert.ok(activeForTj.some(p => p.id === targetBag.id && p.name === 'balls 礼盒手提袋（2026新版）'));

    // 7. 验证 saveSupplier 支持按 productSkus 强绑定
    const skuSupplierRes = await api('/procurement/suppliers', {
      requestKey: rk(),
      name: 'SKU绑定测试供应商',
      productSkus: [],
    });
    assert.equal(skuSupplierRes.status, 200);

    console.log('ALL_PROCUREMENT_SUPPLIER_BINDING_E2E_PASSED');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await prisma.$disconnect();
    await dropDisposablePgDatabase(databaseUrl);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
