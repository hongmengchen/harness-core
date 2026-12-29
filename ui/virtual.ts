import {
  Virtualizer,
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
} from '@tanstack/virtual-core'

type RowOptions<T> = {
  key: (item: T, index: number) => string
  render: (item: T, index: number) => HTMLElement
  estimate: (item: T) => number
  active?: number
}
const disposers = new WeakMap<HTMLElement, () => void>()

// Disconnect observers and remove scroll handlers on every search, scan or
// drill-down. Commands and the data from which the list is derived stay alive.
export function clearRows(host: HTMLElement) {
  disposers.get(host)?.()
  disposers.delete(host)
  host.replaceChildren()
}

export function renderRows<T>(host: HTMLElement, rows: T[], options: RowOptions<T>) {
  clearRows(host)
  const active = options.active ?? -1
  if (rows.length <= 80) {
    host.replaceChildren(...rows.map(options.render))
    if (active >= 0) host.children[active]?.scrollIntoView({ block: 'nearest' })
    return
  }
  const content = document.createElement('div')
  content.style.position = 'relative'
  host.append(content)
  const mounted = new Map<number, HTMLElement>()
  let frame = 0
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(paint)
  }
  const virtual = new Virtualizer<HTMLElement, HTMLElement, string>({
    count: rows.length,
    overscan: 7,
    getScrollElement: () => host,
    getItemKey: (index) => options.key(rows[index], index),
    estimateSize: (index) => options.estimate(rows[index]),
    observeElementOffset,
    observeElementRect,
    scrollToFn: elementScroll,
    initialRect: { width: host.clientWidth, height: host.clientHeight || 400 },
    initialOffset: host.scrollTop,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range)
      const focused = document.activeElement?.closest<HTMLElement>('[data-virtual-row]')
      if (focused && content.contains(focused)) {
        const index = Number(focused.dataset.index)
        if (!indexes.includes(index)) indexes.push(index)
      }
      return indexes.sort((a, b) => a - b)
    },
    onChange: schedule,
  })
  function paint() {
    frame = 0
    const items = virtual.getVirtualItems()
    const keep = new Set(items.map((item) => item.index))
    for (const [index, wrapper] of mounted) {
      if (!keep.has(index) && !wrapper.contains(document.activeElement)) {
        wrapper.remove()
        mounted.delete(index)
      }
    }
    content.style.height = virtual.getTotalSize() + 'px'
    let previous: HTMLElement | null = null
    for (const { index, start } of items) {
      let wrapper = mounted.get(index)
      if (!wrapper) {
        wrapper = document.createElement('div')
        wrapper.dataset.index = String(index)
        wrapper.dataset.virtualRow = ''
        wrapper.style.cssText = 'position:absolute;inset:0 0 auto;display:flow-root'
        wrapper.append(options.render(rows[index], index))
        content.insertBefore(wrapper, previous ? previous.nextSibling : content.firstChild)
        mounted.set(index, wrapper)
        virtual.measureElement(wrapper)
      }
      wrapper.style.transform = 'translateY(' + start + 'px)'
      previous = wrapper
    }
    virtual.measureElement(null)
  }
  const dispose = virtual._didMount()
  virtual._willUpdate()
  if (active >= 0) virtual.scrollToIndex(active, { align: 'auto' })
  if (frame) cancelAnimationFrame(frame)
  paint()
  disposers.set(host, () => {
    dispose()
    cancelAnimationFrame(frame)
    mounted.clear()
  })
}
