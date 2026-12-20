// jsdom は配置を計らないので、要素の clientHeight はいつも 0 になる。
// 会話の枠（.ws-messages）は「clientHeight が 0＝隠れている」と読む（keepView の手順 1・既読の isWatching）ので、
// そのままだと、どのテストでも枠が隠れていることになり、既読も送られない。
// そこで、つながっていて、自分と上に hidden がない会話の枠だけ、窓の高さ 500 と答える（ほかの要素は今までどおり 0）。
// 大きさを自分で決めるテスト（jumpWorld の guardScroll・fakeFrame・枠に直接 defineProperty するもの）は、それが勝つ。

const saved = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')
  ?? Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')

export const DEFAULT_FRAME_HEIGHT = 500

export function installFrameSize(): void {
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      if (this.isConnected && this.classList.contains('ws-messages') && this.closest('[hidden]') === null) {
        return DEFAULT_FRAME_HEIGHT
      }
      return 0
    },
  })
}

export function removeFrameSize(): void {
  if (saved !== undefined) {
    Object.defineProperty(Element.prototype, 'clientHeight', saved)
  } else {
    Reflect.deleteProperty(Element.prototype, 'clientHeight')
  }
}
