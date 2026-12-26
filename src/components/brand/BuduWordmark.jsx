/**
 * budu 官方字标（几何包豪斯等宽无衬线，全小写）。
 *
 * 唯一矢量来源：brand/web/budu-wordmark.svg —— b / u / d / u 四个字母独立描边、
 * 平切端点、字间距充足。此处内联以便随 currentColor 着色（深色卡面压印、浅色导航），
 * 绝不使用系统字体拼写或大写 BUDU 替代。
 */
export const BUDU_WORDMARK_VIEWBOX = '222.5192 233.8839 396.8512 127.5082'
export const BUDU_WORDMARK_RATIO = 396.8512 / 127.5082

export default function BuduWordmark({ className = '', height, title, style }) {
  const sizing = height ? { height, width: height * BUDU_WORDMARK_RATIO, ...style } : style
  return (
    <svg
      viewBox={BUDU_WORDMARK_VIEWBOX}
      className={className}
      style={sizing}
      role="img"
      aria-label="budu"
      data-testid="budu-wordmark"
      focusable="false"
    >
      {title ? <title>{title}</title> : null}
      <g fill="currentColor" transform="translate(0 595.276) scale(1 -1)">
        <rect x="222.519" y="277.666" width="18.998" height="83.726" />
        <rect x="496.291" y="277.666" width="18.997" height="83.726" />
        <path d="M575.5874 235.4646 C551.4454 235.4646 531.8044 254.0226 531.8044 276.8326 L531.8044 316.5756 L550.8024 316.5756 L550.8024 276.8326 C550.8024 264.4976 561.9204 254.4616 575.5874 254.4616 C589.2544 254.4616 600.3734 264.4976 600.3734 276.8326 L600.3734 316.5756 L619.3704 316.5756 L619.3704 276.8326 C619.3704 254.0226 599.7294 235.4646 575.5874 235.4646 Z" />
        <path d="M369.1689 235.4646 C345.0269 235.4646 325.3859 254.0226 325.3859 276.8326 L325.3859 316.5756 L344.3839 316.5756 L344.3839 276.8326 C344.3839 264.4976 355.5019 254.4616 369.1689 254.4616 C382.8359 254.4616 393.9549 264.4976 393.9549 276.8326 L393.9549 316.5756 L412.9519 316.5756 L412.9519 276.8326 C412.9519 254.0226 393.3109 235.4646 369.1689 235.4646 Z" />
        <path fillRule="nonzero" d="M266.3022 302.4519 C252.6352 302.4519 241.5172 291.3329 241.5172 277.6659 C241.5172 263.9999 252.6352 252.8809 266.3022 252.8809 C279.9692 252.8809 291.0882 263.9999 291.0882 277.6659 C291.0882 291.3329 279.9692 302.4519 266.3022 302.4519 Z M266.3022 233.8839 C242.1602 233.8839 222.5192 253.5249 222.5192 277.6659 C222.5192 301.8079 242.1602 321.4489 266.3022 321.4489 C290.4442 321.4489 310.0852 301.8079 310.0852 277.6659 C310.0852 253.5249 290.4442 233.8839 266.3022 233.8839 Z" />
        <path fillRule="nonzero" d="M471.5054 302.4519 C457.8384 302.4519 446.7204 291.3329 446.7204 277.6659 C446.7204 263.9999 457.8384 252.8809 471.5054 252.8809 C485.1724 252.8809 496.2914 263.9999 496.2914 277.6659 C496.2914 291.3329 485.1724 302.4519 471.5054 302.4519 Z M471.5054 233.8839 C447.3644 233.8839 427.7234 253.5249 427.7234 277.6659 C427.7234 301.8079 447.3644 321.4489 471.5054 321.4489 C495.6474 321.4489 515.2884 301.8079 515.2884 277.6659 C515.2884 253.5249 495.6474 233.8839 471.5054 233.8839 Z" />
      </g>
    </svg>
  )
}

/**
 * 将文案中的 `budu`（大小写精确匹配小写官方字标）内联替换为圆润官方矢量字标，
 * 确保侧栏、顶栏、页脚、标题与空态中不出现生硬的系统字体 `budu` 纯文本。
 */
export function BuduBrandText({ text, height = 12, className = '', wordmarkClassName = '' }) {
  if (!text || typeof text !== 'string' || !text.includes('budu')) {
    return <span className={className}>{text}</span>
  }
  const parts = text.split(/(budu)/g)
  return (
    <span className={`inline-flex items-baseline gap-0.5 ${className}`.trim()}>
      {parts.map((part, idx) =>
        part === 'budu' ? (
          <BuduWordmark
            key={idx}
            height={height}
            className={`inline-block shrink-0 align-[-0.08em] ${wordmarkClassName}`.trim()}
          />
        ) : part ? (
          <span key={idx}>{part}</span>
        ) : null,
      )}
    </span>
  )
}
