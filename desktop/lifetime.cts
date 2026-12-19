const {Context} = require('cordis')
const root = new Context()

// Cordis stays in the host. Plugins only see the versioned desktop bridge.
export async function activate() {
  const fiber = root.plugin(() => {})
  await fiber
  let closing: Promise<void> | undefined
  return {
    own(dispose:()=>unknown) {
      fiber.ctx.effect(() => dispose)
    },
    dispose() {
      return closing ??= fiber.dispose()
    }
  }
}
