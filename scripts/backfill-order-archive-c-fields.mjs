/**
 * 幂等回填脚本：从本地 PostgreSQL `online_order_archive.raw` 抽取 C 类结构化字段
 * 写入新增列：discount_cents / coupon_name / coupon_template_id / cancel_reason /
 *             wechat_shipping_status / gifts_json / pickup_code / pickup_date
 *
 * 标准上线顺序：
 *   1. prisma migrate deploy
 *   2. 发布新镜像
 *   3. node /app/scripts/backfill-order-archive-c-fields.mjs --dry-run
 *   4. node /app/scripts/backfill-order-archive-c-fields.mjs
 *
 * 隐私红线：严禁打印任何订单 raw 原文、买家 PII 或 pickupCode 码值；仅输出非 PII 计数汇总。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma, dbReady } from '../server/pg.js'
import { canonicalizeGiftsJson, extractArchiveExtendedFields } from '../server/order-archive-sync.js'

function hasExtendedDiff(existing, target) {
  return BigInt(existing.discountCents ?? 0) !== BigInt(target.discountCents ?? 0)
    || String(existing.couponName || '') !== String(target.couponName || '')
    || String(existing.couponTemplateId || '') !== String(target.couponTemplateId || '')
    || String(existing.cancelReason || '') !== String(target.cancelReason || '')
    || String(existing.wechatShippingStatus || '') !== String(target.wechatShippingStatus || '')
    || canonicalizeGiftsJson(existing.giftsJson) !== canonicalizeGiftsJson(target.giftsJson)
    || String(existing.pickupCode || '') !== String(target.pickupCode || '')
    || String(existing.pickupDate || '') !== String(target.pickupDate || '')
}

export async function backfillOrderArchiveExtendedFields({
  db = prisma,
  dryRun = false,
  batchSize = 200,
} = {}) {
  const safeBatchSize = Math.max(1, Math.min(1000, Math.floor(Number(batchSize) || 200)))
  let cursorId = null
  let scanned = 0
  let wouldUpdate = 0
  let updated = 0
  let unchanged = 0
  const coverage = {
    hasCouponName: 0,
    hasCouponTemplateId: 0,
    hasDiscount: 0,
    hasCancelReason: 0,
    hasWechatShippingStatus: 0,
    hasGifts: 0,
    hasPickupCode: 0,
    hasPickupDate: 0,
  }

  while (true) {
    const rows = await db.onlineOrderArchive.findMany({
      take: safeBatchSize,
      ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      orderBy: { id: 'asc' },
      select: {
        id: true,
        raw: true,
        discountCents: true,
        couponName: true,
        couponTemplateId: true,
        cancelReason: true,
        wechatShippingStatus: true,
        giftsJson: true,
        pickupCode: true,
        pickupDate: true,
      },
    })
    if (!Array.isArray(rows) || rows.length === 0) break

    for (const row of rows) {
      scanned += 1
      const target = extractArchiveExtendedFields(row.raw || {})
      if (target.couponName) coverage.hasCouponName += 1
      if (target.couponTemplateId) coverage.hasCouponTemplateId += 1
      if (target.discountCents > 0n) coverage.hasDiscount += 1
      if (target.cancelReason) coverage.hasCancelReason += 1
      if (target.wechatShippingStatus) coverage.hasWechatShippingStatus += 1
      if (Array.isArray(target.giftsJson) && target.giftsJson.length > 0) coverage.hasGifts += 1
      if (target.pickupCode) coverage.hasPickupCode += 1
      if (target.pickupDate) coverage.hasPickupDate += 1

      if (!hasExtendedDiff(row, target)) {
        unchanged += 1
        continue
      }
      wouldUpdate += 1
      if (!dryRun) {
        await db.onlineOrderArchive.update({
          where: { id: row.id },
          data: target,
        })
        updated += 1
      }
    }

    if (rows.length < safeBatchSize) break
    cursorId = rows[rows.length - 1].id
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    scanned,
    wouldUpdate,
    updated,
    unchanged,
    coverage,
  }
}

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const batchArg = args.find((a) => a.startsWith('--batch-size='))
  const batchSize = batchArg ? Number(batchArg.split('=')[1]) : 200
  if (!dbReady()) {
    console.error(JSON.stringify({ ok: false, error: 'DATABASE_NOT_CONFIGURED' }))
    process.exit(1)
  }
  backfillOrderArchiveExtendedFields({ db: prisma, dryRun, batchSize })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2))
      process.exit(0)
    })
    .catch((err) => {
      console.error(JSON.stringify({ ok: false, error: String(err?.message || 'BACKFILL_FAILED') }))
      process.exit(1)
    })
}
