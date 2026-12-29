// Contextual types for the small native DOM frontends. Events are bound
// directly on the element by credential-ui.ts, never delegated to a parent.
type NoticeValue = { kind: string; text: string }
type ContentNode = string | number | Node | null | undefined | boolean | ContentNode[]
type DirectEvent<T extends HTMLElement> = Event & { target: T; currentTarget: T }
type ElementAttrs<T extends HTMLElement> = {
  [name: string]: unknown
  onInput?: (event: DirectEvent<T>) => void
  onChange?: (event: DirectEvent<T>) => void
  onClick?: (event: MouseEvent) => void
  onKeydown?: (event: KeyboardEvent) => void
  onKeyDown?: (event: KeyboardEvent) => void
}
interface Window {
  desk?: {
    invoke: (method: string, ...args: unknown[]) => Promise<unknown>
    on: (event: 'visibility', handler: (value: boolean) => void) => () => void
    route?: (kind: string, data: unknown) => Promise<unknown>
  }
  credentialUI: {
    el<K extends keyof HTMLElementTagNameMap>(
      tag: K,
      attrs: ElementAttrs<HTMLElementTagNameMap[K]> | null,
      ...children: ContentNode[]
    ): HTMLElementTagNameMap[K]
    badge(kind: string, text: string, dot?: boolean): HTMLElement
    notice(value: NoticeValue | null, style?: string): HTMLElement | null
  }
}
