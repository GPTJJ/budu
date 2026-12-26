/** 通用卡片容器：标题 + 副标题 + 右侧操作区 */
export default function Card({ title, subtitle, action, children, className = '' }) {
  return (
    <section className={`card flex h-full flex-col p-4 sm:p-6 ${className}`}>
      <div className="mb-4 flex items-start justify-between gap-3 sm:mb-5">
        <div>
          <h3 className="text-balance text-[15px] font-semibold tracking-apple-snug text-ink">{title}</h3>
          {subtitle && <p className="mt-1 text-pretty text-xs text-ink-secondary">{subtitle}</p>}
        </div>
        {action}
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </section>
  )
}
