import capybaraFabImg from '../../assets/capybara-ai-fab.png'

export default function AiAssistantFab({ onClick }) {
  return (
    <button
      type="button"
      data-testid="ai-assistant-fab"
      aria-label="打开 AI 助手"
      title="AI 经营助手"
      data-swipe-back-ignore="true"
      data-pull-to-refresh-ignore="true"
      onClick={onClick}
      className="budu-no-callout fixed right-4 bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-30 inline-flex min-h-[44px] min-w-[46px] select-none items-center justify-center border-0 bg-transparent p-0 transition-transform duration-150 hover:scale-[1.04] active:scale-[0.94] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-budusky-300 focus-visible:ring-offset-2 lg:bottom-7 lg:right-7"
    >
      <img
        src={capybaraFabImg}
        alt=""
        aria-hidden="true"
        draggable={false}
        className="pointer-events-none block h-auto w-[46px] select-none drop-shadow-[0_3px_8px_rgba(15,23,42,0.14)]"
      />
    </button>
  )
}
