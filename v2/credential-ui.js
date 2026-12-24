'use strict';

(() => {
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag)
    if (tag === 'button') node.type = 'button'
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue
      if (key === 'class') node.className = value
      else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (['checked', 'disabled', 'selected'].includes(key)) node[key] = !!value
      else node.setAttribute(key, value === true ? '' : String(value))
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue
      node.append(typeof child === 'string' ? document.createTextNode(child) : child)
    }
    return node
  }

  function badge(kind, text, dot = false) {
    return el('span', { class: 'badge' + (kind ? ' ' + kind : '') }, dot && el('span', { class: 'dot' }), text)
  }

  function notice(value, style) {
    return value ? el('div', { class: 'notice ' + value.kind, role: 'status', style }, value.text) : null
  }

  window.credentialUI = Object.freeze({ el, badge, notice })
})()
