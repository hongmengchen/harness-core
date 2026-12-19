// Compile the shared sources in the consuming project's pinned TypeScript toolchain.
// Write to runtime/ so unpacked workers, CLI ZIP and ASAR resolve the same files.
const path = require('node:path')
const fs = require('node:fs')
const {execFileSync} = require('node:child_process')
const tsc = require.resolve('typescript/bin/tsc', {paths:[process.cwd()]})
const src = path.join(__dirname,'desktop')
const declared = new Set(fs.readFileSync('.gitignore','utf8').split(/\r?\n/))
const files = fs.readdirSync(src).filter(f=>f.endsWith('.cts')).map(f=>path.join(src,f))
function compile(inputs, folder = 'runtime'){
  if(!inputs.length) return
  for(const input of inputs) {
    const output='/'+folder+'/'+path.basename(input,'.cts')+'.cjs'
    if(!declared.has(output)) throw Error('Refusing to overwrite undeclared output '+output)
  }
  execFileSync(process.execPath,[tsc,'--strict','--skipLibCheck','--noEmitOnError','--target','ES2022','--module','Node16','--types','node','--outDir',path.resolve(folder),...inputs],{stdio:'inherit'})
}
compile(files)
const local = []
const app = path.resolve('desktop')
if(fs.existsSync(app)) {
  for (const f of fs.readdirSync(app).filter(f=>f.endsWith('.cts'))) {
    if (fs.existsSync(path.join(src,f))) throw Error('Shared module shadowed: '+f)
    local.push(path.join(app,f))
  }
}
compile(local)
// Optional outputs must be explicitly declared by the consuming application.
if (declared.has('/electron/open-project.cjs')) {
  compile([path.join(src, 'project', 'open-project.cts')], 'electron')
}
if (declared.has('/runtime/theme.css')) {
  fs.copyFileSync(path.join(__dirname, 'theme', 'theme.css'), path.resolve('runtime/theme.css'))
}
