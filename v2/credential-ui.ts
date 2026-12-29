'use strict'

;(() => {
  function el(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) {
    const node = document.createElement(tag)
    if (tag === 'button') (node as HTMLButtonElement).type = 'button'
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue
      if (key === 'class') node.className = String(value)
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value as EventListener)
      else if (['checked', 'disabled', 'selected'].includes(key)) Reflect.set(node, key, !!value)
      else node.setAttribute(key, value === true ? '' : String(value))
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue
      node.append(typeof child === 'string' ? document.createTextNode(child) : (child as Node))
    }
    return node
  }

  function badge(kind: string, text: string, dot = false) {
    return el('span', { class: 'badge' + (kind ? ' ' + kind : '') }, dot && el('span', { class: 'dot' }), text)
  }

  function notice(value: { kind: string; text: string } | null, style?: string) {
    return value ? el('div', { class: 'notice ' + value.kind, role: 'status', style }, value.text) : null
  }

  Object.assign(window, { credentialUI: Object.freeze({ el, badge, notice }) })
})()
