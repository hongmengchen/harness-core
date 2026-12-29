'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')

function load() {
  const window = {}
  const document = {
    createElement(tag) {
      return { tag, events: {}, attrs: {}, children: [],
        addEventListener(name, fn) { this.events[name] = fn },
        setAttribute(name, value) { this.attrs[name] = value },
        append(child) { this.children.push(child) },
      }
    },
    createTextNode(text) { return { text } },
  }
  vm.runInNewContext(require('esbuild').transformSync(fs.readFileSync(path.join(__dirname, '../v2/credential-ui.ts'), 'utf8'), { loader: 'ts' }).code, { window, document })
  return window.credentialUI
}

test('credential UI buttons use click handlers and never default to submit', () => {
  const { el } = load()
  let called = false
  const button = el('button', { disabled: true, onClick: () => { called = true } }, 'Save')
  assert.equal(button.type, 'button')
  assert.equal(button.disabled, true)
  button.events.click()
  assert.equal(called, true)
})

test('status and notices preserve status semantics and render text literally', () => {
  const { badge, notice } = load()
  assert.equal(badge('warn', 'Soon', true).className, 'badge warn')
  const warning = notice({ kind: 'err', text: '<example>' })
  assert.equal(warning.attrs.role, 'status')
  assert.equal(warning.children[0].text, '<example>')
  assert.equal(notice(null), null)
})
