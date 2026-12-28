(function (root) {
  var Fmt = root.AMFormat
  var LOCAL = 'local'
  var ADD = 'add'
  var STATES = {
    starting: ['Starting…', 'Opening a stats terminal on this machine.'],
    offline: ['Not connected', 'Check that it is awake and online, then connect to it in Orca.'],
    empty: ['No workspace', 'Add a project or folder on that machine in Orca. Stats need a workspace there to run in.'],
    unsupported: ['Not supported', 'Stats from Windows machines are not supported yet.'],
    stale: ['Not responding', 'No new numbers for 20 seconds, so the old ones are hidden.'],
    failed: ['No stats', 'Could not read stats from this machine. Trying again every 30 seconds.']
  }

  function esc(s) { return String(s).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] }) }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null }
  function share(m) { return m && m.total > 0 ? m.used / m.total * 100 : null }
  function os(p) { return p === 'darwin' ? 'macOS' : p === 'linux' ? 'Linux' : p === 'win32' ? 'Windows' : '' }
  var OFFLINE = {
    ssh: 'Check that it is awake and online, then connect to it in Settings → SSH hosts.',
    server: 'Check that it is awake, online and running Orca. If you use Tailscale, it must be on for both computers. Then look for Connect in Settings → Remote Orca Servers.'
  }

  function why(m) { return m.state === 'offline' ? OFFLINE[m.kind] || stateOf(m)[1] : stateOf(m)[1] }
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
    var html = '<div class="mlist">' + row(LOCAL, ctx.name || 'This computer', ctx.name ? 'This computer' : 'Open the full view', local, 'Reading…', ctx)
    var error = ctx.error || (r && r.error)
    if (r) html += r.machines.map(function (m) { return row(m.id, m.name, sub(m), m.sample, stateOf(m)[0], ctx) }).join('')
    html += '</div>'
    if (error) return html + '<div class="note">' + esc(error) + '</div>'
    if (!r) return html + '<div class="note">Looking for your machines…</div>'
    if (!r.machines.length) return html + guide()
    return html + '<a class="madd" data-machine="' + ADD + '" tabindex="0">Add a machine</a>' + '<div class="mnote mut">While this page is open, each connected machine runs a small stats terminal in one of its Orca workspaces. It closes when you leave.</div>'
  }

  function steps(title, from, items) {
    return '<div class="mstep"><b>' + title + '</b><ol class="msteps" start="' + from + '">' + items.map(function (t) { return '<li>' + t + '</li>' }).join('') + '</ol></div>'
  }

  function guide() {
    return '<div class="mguide">' +
      steps('On the other computer', 1, [
        'Open a project in Orca.',
        '<b>Settings → Remote Orca Servers → Share</b>',
        '<b>Another device → Create link</b>',
        'Copy the <b>Access link</b>. Keep it private.'
      ]) +
      steps('On this computer', 5, [
        '<b>Settings → Remote Orca Servers → Add server</b>',
        'Paste the link.'
      ]) +
      '<div class="mut">Connections work one way.<br>SSH: <b>Settings → SSH hosts</b>, then open a project there.</div></div>'
  }

  function guidePage(ctx) {
    return '<div class="mtop"><a class="ib" data-mback title="All machines" aria-label="All machines" tabindex="0">' + ctx.icon('back') + '</a><b>Add a machine</b></div>' + guide()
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
    if (!s) return head + '<div class="note"><b>' + stateOf(m)[0] + '</b><br>' + why(m) + '</div>'
    var cpu = num(s.cpu)
    var mem = share(s.memory)
    var disk = share(s.disk)
    var html = '<div class="mut">' + (m.full === 'summary' ? 'Showing a summary. All stats need Orca or Node on that machine.' : m.full === 'failed' ? 'Could not load all stats. Trying again.' : 'Loading all stats…') + '</div>' + block('CPU', cpu === null ? '–' : Fmt.pct(cpu), s.cores ? s.cores + ' cores' : '', ctx.meter(cpu || 0, 'cpu'))
    if (s.memory) html += block('Memory', Fmt.memSize(s.memory.used), 'of ' + Fmt.memSize(s.memory.total), ctx.meter(mem || 0, 'mem'))
    if (s.net) html += block('Network', '↓ ' + Fmt.rate(s.net.down) + ' ↑ ' + Fmt.rate(s.net.up), '')
    if (s.disk) html += block('Disk', Fmt.diskSize(s.disk.free) + ' free', 'R ' + Fmt.rate(s.disk.read) + ' · W ' + Fmt.rate(s.disk.write) + ' · ' + Fmt.diskSize(s.disk.total) + ' total', ctx.meter(disk || 0, 'disk'))
    return head + html + top(['Top by CPU', 'CPU'], s.byCpu, Fmt.cpu) + top(['Top by memory', 'Mem'], s.byMem, Fmt.memSize)
  }

  function short(name) {
    return String(name).replace(/^.+['’]s\s+(?=\S)/, '')
  }

  function title(open, remote) {
    if (open === ADD) return 'Add a machine'
    var m = open && remote && remote.machines.filter(function (x) { return x.id === open })[0]
    return m ? m.name : 'Machines'
  }

  function view(ctx) {
    if (ctx.open === ADD) return '<div class="mv">' + guidePage(ctx) + '</div>'
    var open = ctx.open && ctx.remote && ctx.remote.machines.filter(function (m) { return m.id === ctx.open })[0]
    return '<div class="mv">' + (open ? detail(open, ctx) : list(ctx)) + '</div>'
  }

  root.AMMachines = { LOCAL: LOCAL, ADD: ADD, view: view, short: short, title: title }
})(typeof globalThis !== 'undefined' ? globalThis : this)
