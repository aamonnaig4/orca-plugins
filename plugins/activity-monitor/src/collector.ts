export const FAST_MS = 2000
export const FULL_MS = 30 * 60_000

export const MAC_PLAN = {
  disk: '/System/Volumes/Data',
  fast: [
    ['vm_stat'],
    ['sysctl', 'vm.swapusage', 'kern.memorystatus_vm_pressure_level'],
    ['netstat', '-ibn'],
    ['ioreg', '-r', '-d', '1', '-c', 'IOAccelerator'],
    ['ioreg', '-r', '-c', 'IOBlockStorageDriver', '-w0']
  ],
  procs: [['ps', '-Aceo', 'pid=,ppid=,pcpu=,rss=,user=,time=,lstart=,comm=']],
  slow: [
    ['top', '-l', '2', '-s', '1', '-stats', 'pid,threads,ports,idlew,power'],
    ['ioreg', '-r', '-c', 'IOAccelerator', '-l', '-d', '3'],
    ['pmset', '-g', 'assertions']
  ],
  sockets: [['nettop', '-P', '-L', '1', '-x', '-J', 'bytes_in,bytes_out']],
  rare: [
    ['sysctl', '-n', 'hw.perflevel0.logicalcpu'],
    ['sysctl', '-n', 'hw.perflevel1.logicalcpu'],
    ['sysctl', '-n', 'machdep.cpu.brand_string'],
    ['route', '-n', 'get', 'default'],
    ['networksetup', '-listallhardwareports'],
    ['pmset', '-g', 'batt'],
    ['ioreg', '-rn', 'AppleSmartBattery']
  ]
}

const PROGRAM = `
const [n,plan]=process.argv.slice(1),cp=require("child_process"),fs=require("fs"),os=require("os"),z=require("zlib");
const mac=process.platform=="darwin",P=JSON.parse(plan),env={...process.env,LC_ALL:"C",LANG:"C",PATH:process.env.PATH+":/usr/sbin:/sbin"};
delete env.ELECTRON_RUN_AS_NODE;
const keep=(c,t)=>c[0]=="ioreg"&&c[1]!="-rn"?t.split(String.fromCharCode(10)).filter(l=>/[+]-o |UserClientCreator|AppUsage|Statistics|"model"/.test(l)).join(String.fromCharCode(10)):t;
const run=c=>new Promise(r=>cp.execFile(c[0],c.slice(1),{timeout:9000,maxBuffer:1<<26,env},(e,o)=>r([c.join(" "),keep(c,String(o||""))])));
const rd=p=>{try{return fs.readFileSync(p,"utf8")}catch{return ""}},ls=p=>{try{return fs.readdirSync(p)}catch{return []}};
let id=0;
const send=o=>{const m=z.gzipSync(JSON.stringify(o)).toString("base64").match(/.{1,900}/g);id++;process.stdout.write(m.map((x,i)=>["~D",n,id,i,m.length,x].join()).join(String.fromCharCode(10))+String.fromCharCode(10))};
const tier=async(kind,ms,get)=>{for(;;){const at=Date.now();const o={kind,at,...get()};o.out=Object.fromEntries(await Promise.all((o.cmds||[]).map(run)));delete o.cmds;send(o);await new Promise(r=>setTimeout(r,Math.max(200,ms-(Date.now()-at))))}};
const files=l=>Object.fromEntries(l.map(p=>[p,rd(p)])),dirs=l=>Object.fromEntries(l.map(p=>[p,ls(p)]));
const base=()=>{const s=fs.statfsSync(mac?P.disk:os.homedir());return {os:process.platform,cpus:os.cpus().map(c=>c.times),total:os.totalmem(),space:{blocks:s.blocks,bsize:s.bsize,bavail:s.bavail,bfree:s.bfree}}};
const pids=()=>ls("/proc").filter(x=>/^[0-9]+$/.test(x)),B="/sys/class/power_supply",G="/sys/class/drm",W="/sys/bus/pci/drivers/nvidia";
const cards=()=>ls(G).filter(x=>/^card[0-9]+$/.test(x)).flatMap(c=>[G+"/"+c+"/device/gpu_busy_percent",G+"/"+c+"/device/power/runtime_status"]);
const awake=()=>!ls(W).some(d=>rd(W+"/"+d+"/power/runtime_status").trim()=="suspended");
if(mac){for(const [k,ms] of [["rare",30000],["fast",2000],["procs",4000],["slow",5000],["sockets",10000]])tier(k,ms,()=>({...(k=="fast"?base():{}),cmds:P[k]}))}
else{
tier("rare",30000,()=>({cmds:[["getconf","CLK_TCK"],["getconf","PAGESIZE"]],dirs:{...dirs([B]),...Object.fromEntries(ls("/sys/class/net").map(i=>["/sys/class/net/"+i+"/wireless",ls("/sys/class/net/"+i+"/wireless")]))},files:files(["/sys/devices/cpu_core/cpus","/sys/devices/cpu_atom/cpus","/etc/passwd",...ls(B).flatMap(b=>["capacity","status","online","power_now","current_now","voltage_now"].map(f=>B+"/"+b+"/"+f))])}));
tier("fast",2000,()=>({...base(),dirs:dirs([G]),files:files(["/proc/meminfo","/proc/pressure/memory","/proc/net/route","/proc/net/dev","/proc/diskstats",...cards()]),cmds:awake()?[["nvidia-smi","--query-gpu=utilization.gpu,name","--format=csv,noheader,nounits"]]:[]}));
tier("procs",4000,()=>({dirs:{"/proc":pids()},files:files(pids().map(p=>"/proc/"+p+"/stat"))}));
}
process.stdout.on("error",()=>process.exit());setTimeout(()=>process.exit(),${FULL_MS});
`.trim().split('\n').join('')

export function collectorCommand(nonce: string): string {
  if (!/^[a-z0-9]{4,16}$/.test(nonce)) throw new Error('bad nonce')
  const launch = `N=/Applications/Orca.app/Contents/MacOS/Orca; [ -x "$N" ] || N=$(command -v node); [ -n "$N" ] || { echo "~X,${nonce}"; exit; }; ELECTRON_RUN_AS_NODE=1 exec "$N" -e "$1" "$2" "$3"`
  return `sh -c '${launch}' sh '${PROGRAM}' ${nonce} '${JSON.stringify(MAC_PLAN)}'; exit`
}
