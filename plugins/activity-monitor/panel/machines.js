(function (root) {
  var Fmt = root.AMFormat
  var LOCAL = 'local'
  var STATES = {
    starting: ['Starting…', 'Opening a stats terminal on this machine.'],
    offline: ['Not connected', 'Connect to it in Orca to see its stats.'],
    empty: ['No workspace', 'Add a project or folder on this machine in Orca. Stats need a workspace there to run in.'],
    unsupported: ['Not supported', 'Stats from Windows machines are not supported yet.'],
    stale: ['Not responding', 'No new numbers for 20 seconds, so the old ones are hidden.'],
    failed: ['No stats', 'Could not read stats from this machine. Trying again every 30 seconds.']
  }

  function esc(s) { return String(s).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] }) }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null }
  function share(m) { return m && m.total > 0 ? m.used / m.total * 100 : null }
  function os(p) { return p === 'darwin' ? 'macOS' : p === 'linux' ? 'Linux' : p === 'win32' ? 'Windows' : '' }
  function stateOf(m) { return STATES[m.state] || STATES.failed }

  function gauge(label, pct, kind, ctx) {
    return '<span class="mg"><span class="mut">' + label + '</span>' + ctx.meter(pct === null ? 0 : pct, kind) + '<b class="num">' + (pct === null ? '–' : Fmt.pct(pct)) + '</b></span>'
  }

  function row(id, name, sub, sample, state, ctx) {
    var body = sample
      ? gauge('CPU', num(sample.cpu), 'cpu', ctx) + gauge('Mem', share(sample.memory), 'mem', ctx)
      : '<span class="mst mut">' + esc(state) + '</span>'
    return '<a class="mrow" data-machine="' + esc(id) + '" tabindex="0" aria-label="' + esc(name + (sample ? '' : ', ' + state)) + '"><span class="mh"><b>' + esc(name) + '</b><span class="mut">' + esc(sub) + '</span></span>' + body + '</a>'
  }

  function sub(m) { return [os(m.platform), m.kind === 'ssh' ? 'SSH' : 'Orca server'].filter(Boolean).join(' · ') }

  function list(ctx) {
    var r = ctx.remote
    var local = ctx.local ? { cpu: ctx.local.total, memory: ctx.local.memory } : null
    var html = '<div class="mlist">' + row(LOCAL, 'This computer', 'Open the full view', local, 'Reading…', ctx)
    var error = ctx.error || (r && r.error)
    if (r) html += r.machines.map(function (m) { return row(m.id, m.name, sub(m), m.sample, stateOf(m)[0], ctx) }).join('')
    html += '</div>'
    if (error) return html + '<div class="note">' + esc(error) + '</div>'
    if (!r) return html + '<div class="note">Looking for your machines…</div>'
    if (!r.machines.length) return html + '<div class="note">No other machines in Orca yet. Add an SSH host or a remote Orca server in Orca’s settings and it shows up here.</div>'
    return html + '<div class="mnote mut">While this page is open, each connected machine runs a small stats terminal in one of its Orca workspaces. It closes when you leave.</div>'
  }

  function top(title, rows, show) {
    if (!rows || !rows.length) return ''
    return '<table class="ptab"><tr><th>' + title[0] + '</th><th class="n">' + title[1] + '</th></tr>' + rows.map(function (p) {
      return '<tr><td title="' + esc(p.name + ' · pid ' + p.pid) + '">' + esc(p.name) + '</td><td class="n">' + show(p.value) + '</td></tr>'
    }).join('') + '</table>'
  }

  function block(label, value, detail, bar) {
    return '<div class="mb"><div class="mbh"><span class="mut">' + label + '</span><b class="num">' + value + '</b></div>' + (bar || '') + (detail ? '<div class="chips mut"><span>' + detail + '</span></div>' : '') + '</div>'
  }

  function detail(m, ctx) {
    var head = '<div class="mtop"><a class="ib" data-mback title="All machines" aria-label="All machines" tabindex="0">' + ctx.icon('back') + '</a><b>' + esc(m.name) + '</b><span class="mut">' + esc(sub(m)) + '</span></div>'
    var s = m.sample
    if (!s) return head + '<div class="note"><b>' + stateOf(m)[0] + '</b><br>' + stateOf(m)[1] + '</div>'
    var cpu = num(s.cpu)
    var mem = share(s.memory)
    var disk = share(s.disk)
    var html = block('CPU', cpu === null ? '–' : Fmt.pct(cpu), s.cores ? s.cores + ' cores' : '', ctx.meter(cpu || 0, 'cpu'))
    if (s.memory) html += block('Memory', Fmt.memSize(s.memory.used), 'of ' + Fmt.memSize(s.memory.total), ctx.meter(mem || 0, 'mem'))
    if (s.net) html += block('Network', '↓ ' + Fmt.rate(s.net.down) + ' ↑ ' + Fmt.rate(s.net.up), '')
    if (s.disk) html += block('Disk', Fmt.diskSize(s.disk.free) + ' free', 'R ' + Fmt.rate(s.disk.read) + ' · W ' + Fmt.rate(s.disk.write) + ' · ' + Fmt.diskSize(s.disk.total) + ' total', ctx.meter(disk || 0, 'disk'))
    return head + html + top(['Top by CPU', 'CPU'], s.byCpu, Fmt.cpu) + top(['Top by memory', 'Mem'], s.byMem, Fmt.memSize)
  }

  function view(ctx) {
    var open = ctx.open && ctx.remote && ctx.remote.machines.filter(function (m) { return m.id === ctx.open })[0]
    return '<div class="mv">' + (open ? detail(open, ctx) : list(ctx)) + '</div>'
  }

  root.AMMachines = { LOCAL: LOCAL, view: view }
})(typeof globalThis !== 'undefined' ? globalThis : this)
