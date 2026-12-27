export const style=`
:host{display:block;container-type:inline-size;--paper:light-dark(#fff,#151719);--surface:light-dark(#f7f8fa,#1d2024);--ink:light-dark(#20242b,#e7e9ed);--dim:light-dark(#586271,#abb5c2);--line:light-dark(#dce1e7,#373c44);--accent:light-dark(#155bb2,#9ac2ff);--tint:light-dark(#e3efff,#253b56);--ok:light-dark(#16764b,#64dca4);background:var(--paper);color:var(--ink);font:14px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
main [hidden]{display:none!important}main,main *:not(.xterm *){box-sizing:border-box}
main{display:flex;flex-direction:column;height:100%;overflow:hidden}
header,.tools,nav,footer,aside label,button,.strip,.tab{display:flex;align-items:center;gap:8px}
header{height:52px;flex:none;padding:0 16px;border-bottom:1px solid var(--line)}
header strong{font-size:17px;letter-spacing:-.4px}header .name,.muted,small,footer,p,kbd{color:var(--dim)}
button,select,input,textarea{font:inherit;color:inherit;background:transparent;border:0;min-width:0}
button,select{cursor:pointer;border-radius:7px;min-height:34px;padding:6px 9px;font-size:13px}
button{justify-content:center;white-space:nowrap}
button:hover:not(:disabled){background:color-mix(in srgb,var(--ink) 7%,transparent)}
button:disabled{opacity:.56;cursor:default}
button:focus-visible,select:focus-visible,input:focus-visible,textarea:focus-visible,aside label:focus-within{outline:2px solid var(--accent);outline-offset:-2px}
.return{margin-left:auto}svg,i,kbd{flex:none}.name,small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.space{display:flex;min-height:0;flex:1;position:relative}
aside{display:flex;flex-direction:column;gap:8px;width:clamp(212px,23%,288px);padding:14px 10px 6px;background:var(--surface);border-right:1px solid var(--line)}
.fold aside{display:none}
aside label,article input[type=search]{padding:7px 9px;border:1px solid var(--line);border-radius:8px;background:var(--paper);color:var(--dim)}
aside input{flex:1;color:var(--ink);font-size:13px}aside input:focus-visible{outline:none}
kbd{font:12px -apple-system,sans-serif}select{width:100%;color:var(--dim);font-weight:500}option{background:var(--paper)}
.servers{overflow:auto;min-height:0}.servers button{color:var(--ink);width:100%;justify-content:flex-start;text-align:left;padding:10px;gap:10px;margin-bottom:3px}
.servers button[aria-pressed=true]{background:var(--tint);color:var(--accent);font-weight:600}
small{display:block;font-size:12px;font-weight:400;margin-top:2px}
i{width:7px;height:7px;border-radius:50%;background:var(--ok);margin-left:auto}
article{flex:1;min-width:0;display:flex;flex-direction:column}
.tools{padding:10px 16px;justify-content:space-between;border-bottom:1px solid var(--line);flex-wrap:wrap}
.tools b{font-size:16px}nav{gap:5px;flex-wrap:wrap}
nav button,.sftp button:not(.item),section+p button{border:1px solid var(--line)}
nav button[data-action=connect],nav button[data-action=terminal]{background:var(--accent);color:var(--paper);border-color:transparent}
nav button[data-action=connect]:hover,nav button[data-action=terminal]:hover{background:var(--accent);filter:brightness(.93)}
.strip{overflow-x:auto;gap:0;background:var(--surface);border-bottom:1px solid var(--line);flex:none;scrollbar-width:thin}
.tab{flex:none;gap:0;padding:2px 4px;border-right:1px solid var(--line);border-top:2px solid transparent}
.tab[data-current=true]{border-top-color:var(--accent);background:var(--paper);color:var(--accent)}
.tab button[role=tab]{max-width:210px}.tab button+button{padding:4px;color:var(--dim)}
section{flex:1;min-height:0;overflow:auto;position:relative}
.console{height:calc(100% - 28px);min-height:145px;margin:14px;background:var(--paper);overflow:hidden}
.empty{height:100%;display:grid;align-content:center;justify-items:center;padding:24px;text-align:center;overflow-wrap:anywhere}
.empty svg{height:42px;width:42px;color:var(--accent);stroke-width:1.3}
h2{font-size:19px;margin:14px 0 0}p{margin:8px 14px;font-size:13px}
footer{flex:none;border-top:1px solid var(--line);background:var(--surface);justify-content:space-between;padding:7px 16px;font-size:12px}
section .sftp{border:none;border-radius:0;display:grid;gap:10px}
.sftp textarea{border:1px solid var(--line);border-radius:6px}.sftp .item{justify-content:flex-start;white-space:normal}
.sftp .list>.line{border-bottom:1px solid var(--line);padding:4px 0}
@container(max-width:649px){aside{position:absolute;inset:0 auto 0 0;width:min(85%,280px);z-index:5;box-shadow:6px 0 20px #0001}.tools,header{padding:7px 9px}nav button{padding:5px 7px}.tools{gap:4px}.tools b{font-size:14px}.tab button[role=tab]{max-width:155px}}
@media(prefers-reduced-motion:no-preference){button{transition:background-color .12s ease,color .12s ease}}
`
