import {build} from 'esbuild'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
export async function bundle(manage){
  const version = typeof process !== 'undefined' ? (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version) : '0.2.0'
  const result=await build({absWorkingDir:import.meta.dirname,entryPoints:['entry.jsx'],bundle:true,
    write:false,format:'iife',globalName:'workbench',minify:true,
    ...(manage?{inject:['deck-export.jsx']} : {}),
    define:{'process.env.NODE_ENV':'"production"',__SSH_OPS_VERSION__:JSON.stringify(version),...(manage?{
      XTERM_CSS:JSON.stringify(readFileSync(require.resolve('@xterm/xterm/css/xterm.css'),'utf8'))
    }:{TerminalDeck:'undefined'})}})
  return result.outputFiles[0].text
}
