import { APP_VERSION } from '../version'
import BuduWordmark from './brand/BuduWordmark'

const ICP_NUMBER = '京ICP备2026054094号-1'
const ICP_URL = 'https://beian.miit.gov.cn/'

export default function ComplianceFooter({ className = '' }) {
  return (
    <footer className={`text-center text-[11px] leading-5 text-ink-tertiary ${className}`.trim()}>
      <p className="flex flex-wrap items-baseline justify-center gap-x-1">
        <span>© 2026</span>
        <BuduWordmark height={10} className="inline-block text-ink-secondary" />
        <span>甜品 ·</span>
        <BuduWordmark height={10} className="inline-block text-ink-secondary" />
        <span>Operating System {APP_VERSION}</span>
      </p>
      <p>
        <span>北京三三得久企业管理有限公司</span>
        <span className="mx-1.5 text-ink-tertiary/60" aria-hidden="true">·</span>
        <a
          href={ICP_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="underline-offset-2 transition hover:text-budu-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-budu-300"
        >
          {ICP_NUMBER}
        </a>
      </p>
    </footer>
  )
}
