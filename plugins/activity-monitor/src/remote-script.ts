export const FRAME_SECONDS = 2
export const MAX_FRAMES = 600

const MAC = [
  'sysctl -n hw.memsize hw.logicalcpu | p i',
  'iostat -n 0 -w 1 -c 2 | tail -1 | p c',
  'vm_stat | grep -E "page size|Anonymous|purgeable|wired|occupied|File-backed" | p v',
  'f=$(route -n get default | grep interface: | cut -d: -f2 | tr -d " ")',
  'netstat -ibn -I "$f" | grep Link | p n',
  'ioreg -r -c IOBlockStorageDriver -w0 | grep -oE "Bytes .(Read|Write)..=[0-9]+" | p o',
  'df -kP /System/Volumes/Data | tail -1 | p d',
  'ps -Aceo pid=,pcpu=,rss=,comm= -r | head -8 | p t',
  'ps -Aceo pid=,pcpu=,rss=,comm= -m | head -8 | p m'
]

const LINUX = [
  'getconf _NPROCESSORS_ONLN | p i',
  'grep "^cpu " /proc/stat | p c',
  'grep -E "^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|Shmem|SwapTotal|SwapFree):" /proc/meminfo | p v',
  'grep -E "^[^[:space:]]+[[:space:]]00000000[[:space:]]" /proc/net/route | head -4 | p r',
  'grep : /proc/net/dev | grep -vE "^ *(lo|veth|br-|docker)" | p n',
  'grep -E " (sd[a-z]+|hd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme[0-9]+n[0-9]+|mmcblk[0-9]+) " /proc/diskstats | p o',
  'df -kP "$HOME" | tail -1 | p d',
  'top -b -n 2 -d 1 | grep -A 8 "PID USER" | p t',
  'ps -eo pid=,pcpu=,rss=,comm= --sort=-rss | head -8 | p m'
]

export function remoteScript(nonce: string): string {
  if (!/^[a-z0-9]{4,16}$/.test(nonce)) throw new Error('bad nonce')
  const body = [
    'export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin"',
    'p() { tr -s "[:blank:]" "," | cut -c1-150 | sed "s/^/~$1,/"; }',
    'k=$(uname -s)',
    'i=0',
    `while [ $i -lt ${MAX_FRAMES} ]; do i=$((i+1))`,
    `echo "~B,${nonce},$i,$k,$(date +%s)"`,
    `if [ "$k" = Darwin ]; then ${MAC.join('; ')}; else ${LINUX.join('; ')}; fi 2>/dev/null`,
    `echo "~E,${nonce},$i"`,
    `sleep ${FRAME_SECONDS}`,
    'done'
  ].join('; ')
  return `sh -c '${body}'; exit`
}
