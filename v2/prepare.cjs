'use strict'
// Preserve the existing offline CLI for release maintainers.
const { prepare } = require('./prepare.mts')
if (require.main === module) prepare(...process.argv.slice(2))
module.exports = { prepare }
