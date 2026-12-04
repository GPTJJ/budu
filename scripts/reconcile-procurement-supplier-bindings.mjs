#!/usr/bin/env node
/**
 * 一次性采购供应商商品绑定诊断与历史数据修复脚本。
 *
 * 用途：
 *   排查并修复「供应商已绑定某条已停用采购用途的历史商品（如 balls 礼盒手提袋 / balls 礼盒-物料），
 *   而商品中心当前启用采购的是另一条存在空格/连字符/括号微调差异的商品（如 SKU BUDU-MAT-39ED4A87692802839A125BF1、
 *   BUDU-MAT-31810E7BD9CFE9EABFE133A5）」导致采购备单缺失商品的问题。
 *
 * 安全保证（遵循 BUDU Data Authority）：
 *   - 默认为只读 dry-run 模式，绝不自动改库；
 *   - 仅当显式传入 --apply 时才在单事务内逐项加行锁更新，并写入 ProcurementAudit 审计日志；
 *   - 绝不修改历史采购单（ProcurementOrderLine / ProcurementReceipt）的不可变快照；
 *   - 遇到多候选（ambiguous）直接拒绝自动迁移，只输出人工核对清单。
 *
 * 示例：
 *   # 1. 只读诊断（默认 dry-run）
 *   node scripts/reconcile-procurement-supplier-bindings.mjs --supplier="天津工厂（物料）"
 *
 *   # 2. 精确按 SKU 白名单执行一次性迁移回填
 *   node scripts/reconcile-procurement-supplier-bindings.mjs \
 *     --supplier="天津工厂（物料）" \
 *     --allow-sku="BUDU-MAT-39ED4A87692802839A125BF1,BUDU-MAT-31810E7BD9CFE9EABFE133A5" \
 *     --apply
 */
import crypto from 'node:crypto';
import { prisma, dbReady } from '../server/pg.js';
import { id as genId, digest, json } from '../server/purchase-receipt-core.js';
import { planSupplierBindingReconciliation } from '../shared/procurementBindingMatch.js';

function parseArgs(argv) {
  const args = {
    apply: false,
    json: false,
    supplierName: '',
    allowSkus: [],
    actorId: 'system-reconcile',
    actorName: 'reconcile-procurement-supplier-bindings',
    reason: '供应商历史绑定商品按唯一ID/SKU回填修复',
  };
  for (const raw of argv) {
    if (raw === '--apply') args.apply = true;
    else if (raw === '--dry-run') args.apply = false;
    else if (raw === '--json') args.json = true;
    else if (raw.startsWith('--supplier=')) args.supplierName = raw.slice('--supplier='.length).trim();
    else if (raw.startsWith('--allow-sku=')) {
      args.allowSkus.push(...raw.slice('--allow-sku='.length).split(',').map(s => s.trim()).filter(Boolean));
    } else if (raw.startsWith('--reason=')) args.reason = raw.slice('--reason='.length).trim() || args.reason;
    else if (raw.startsWith('--actor-id=')) args.actorId = raw.slice('--actor-id='.length).trim() || args.actorId;
    else if (raw.startsWith('--actor-name=')) args.actorName = raw.slice('--actor-name='.length).trim() || args.actorName;
  }
  return args;
}

export async function runSupplierBindingReconciliation(db, options = {}) {
  const {
    apply = false,
    supplierName = '',
    allowSkus = [],
    skuOverrides = null,
    actorId = 'system-reconcile',
    actorName = 'reconcile-procurement-supplier-bindings',
    reason = '供应商历史绑定商品按唯一ID/SKU回填修复',
  } = options;

  const [suppliers, items] = await Promise.all([
    db.procurementSupplier.findMany({
      select: { id: true, name: true, version: true },
      orderBy: { createdAt: 'asc' },
    }),
    db.inventoryItem.findMany({
      select: {
        id: true,
        name: true,
        sku: true,
        category: true,
        purchaseEnabled: true,
        procurementSupplierId: true,
        version: true,
      },
      orderBy: { name: 'asc' },
    }),
  ]);

  const plan = planSupplierBindingReconciliation(suppliers, items, {
    supplierName,
    allowSkus,
    skuOverrides,
  });

  if (!apply || !plan.matched.length) {
    return {
      mode: apply ? 'APPLY_NOOP' : 'DRY_RUN',
      plan,
      applied: [],
    };
  }

  const applied = await db.$transaction(async tx => {
    await tx.$queryRawUnsafe("SELECT true AS locked FROM pg_advisory_xact_lock(hashtextextended('procurement-binding',0))");
    const results = [];

    for (const entry of plan.matched) {
      const lockIds = [entry.legacy.id, entry.target.id].sort();
      for (const itemId of lockIds) {
        await tx.$queryRawUnsafe('SELECT id FROM "InventoryItem" WHERE id=$1 FOR UPDATE', itemId);
      }
      await tx.$queryRawUnsafe('SELECT id FROM "ProcurementSupplier" WHERE id=$1 FOR UPDATE', entry.supplierId);

      const [legacyRow, targetRow, supplierRow] = await Promise.all([
        tx.inventoryItem.findUnique({ where: { id: entry.legacy.id } }),
        tx.inventoryItem.findUnique({ where: { id: entry.target.id } }),
        tx.procurementSupplier.findUnique({ where: { id: entry.supplierId } }),
      ]);

      if (!supplierRow) throw new Error(`供应商不存在：${entry.supplierId}`);
      if (!legacyRow || legacyRow.procurementSupplierId !== entry.supplierId || legacyRow.purchaseEnabled) {
        throw new Error(`旧商品状态已变化，已中止事务：${entry.legacy.id}`);
      }
      if (!targetRow || !targetRow.purchaseEnabled || targetRow.procurementSupplierId) {
        throw new Error(`目标商品状态已变化（须启用采购且未绑定其他供应商），已中止事务：${entry.target.id}`);
      }

      const unboundLegacy = await tx.inventoryItem.update({
        where: { id: legacyRow.id },
        data: {
          procurementSupplierId: null,
          version: { increment: 1 },
        },
        select: { id: true, name: true, sku: true, purchaseEnabled: true, procurementSupplierId: true, version: true },
      });

      const boundTarget = await tx.inventoryItem.update({
        where: { id: targetRow.id },
        data: {
          procurementSupplierId: entry.supplierId,
          version: { increment: 1 },
        },
        select: { id: true, name: true, sku: true, purchaseEnabled: true, procurementSupplierId: true, version: true },
      });

      const payload = {
        supplierId: entry.supplierId,
        legacyId: legacyRow.id,
        legacySku: legacyRow.sku || '',
        targetId: targetRow.id,
        targetSku: targetRow.sku || '',
        matchMode: entry.matchMode,
      };
      const opKey = `reconcile:${entry.supplierId}:${legacyRow.id}:${targetRow.id}:${crypto.randomUUID()}`;

      await tx.procurementAudit.create({
        data: {
          id: genId('pa'),
          entityId: entry.supplierId,
          orderId: null,
          action: 'SUPPLIER_BINDING_RECONCILE',
          actorId,
          actorName,
          reason,
          before: json({
            legacy: {
              id: legacyRow.id,
              name: legacyRow.name,
              sku: legacyRow.sku,
              purchaseEnabled: legacyRow.purchaseEnabled,
              procurementSupplierId: legacyRow.procurementSupplierId,
              version: legacyRow.version,
            },
            target: {
              id: targetRow.id,
              name: targetRow.name,
              sku: targetRow.sku,
              purchaseEnabled: targetRow.purchaseEnabled,
              procurementSupplierId: targetRow.procurementSupplierId,
              version: targetRow.version,
            },
          }),
          after: json({
            legacy: unboundLegacy,
            target: boundTarget,
          }),
          operationKey: opKey,
          payloadHash: digest(payload),
        },
      });

      results.push({
        supplierId: entry.supplierId,
        supplierName: entry.supplierName,
        legacy: unboundLegacy,
        target: boundTarget,
        operationKey: opKey,
      });
    }

    return results;
  }, { timeout: 30000 });

  return {
    mode: 'APPLIED',
    plan,
    applied,
  };
}

const isCli = import.meta.url === `file://${process.argv[1]}`;
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  if (!dbReady()) {
    console.error('错误：未配置 DATABASE_URL，无法连接数据库。');
    process.exit(1);
  }
  runSupplierBindingReconciliation(prisma, args)
    .then(result => {
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`[reconcile-procurement-supplier-bindings] 模式: ${result.mode}`);
        console.log('汇总:', JSON.stringify(result.plan.summary));
        if (result.plan.matched.length) {
          console.log('\n可迁移映射（唯一匹配）:');
          for (const m of result.plan.matched) {
            console.log(`  - [${m.supplierName}] ${m.legacy.name} (${m.legacy.id} / ${m.legacy.sku || '无SKU'})  -->  ${m.target.name} (${m.target.id} / ${m.target.sku || '无SKU'}) [${m.matchMode}]`);
          }
        }
        if (result.plan.ambiguous.length) {
          console.log('\n存在歧义（已跳过，请人工核对）:');
          for (const a of result.plan.ambiguous) {
            console.log(`  - [${a.supplierName}] ${a.legacy.name} (${a.legacy.id}) => ${a.reason}:`, a.candidates.map(c => `${c.name}(${c.sku || c.id})`).join(', '));
          }
        }
        if (result.plan.unmatched.length) {
          console.log('\n未找到空闲可采购候选（请人工确认商品中心是否开启“可用于采购”）:');
          for (const u of result.plan.unmatched) {
            console.log(`  - [${u.supplierName}] ${u.legacy.name} (${u.legacy.id} / ${u.legacy.sku || '无SKU'})`);
          }
        }
        if (result.mode === 'DRY_RUN' && result.plan.matched.length) {
          console.log('\n当前为只读预演（dry-run）。核对无误后请追加 --apply 执行事务回填。');
        }
      }
      return prisma.$disconnect();
    })
    .catch(async err => {
      console.error('[reconcile-procurement-supplier-bindings] 执行失败:', err.message || err);
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}
