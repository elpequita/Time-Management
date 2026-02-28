import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serveStatic } from 'hono/cloudflare-workers'

type Bindings = {
  DB: D1Database
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('/api/*', cors())

// ─── Serve static files ─────────────────────────────────────────────────────
app.use('/static/*', serveStatic({ root: './public' }))

// ═══════════════════════════════════════════════════════════════════════════════
// EMPLOYEES API
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/employees — list all employees
app.get('/api/employees', async (c) => {
  const { DB } = c.env
  const { results } = await DB.prepare(
    `SELECT e.*, 
      CASE WHEN s.id IS NOT NULL THEN 1 ELSE 0 END as is_clocked_in,
      s.clock_in as session_start
     FROM employees e
     LEFT JOIN active_sessions s ON e.id = s.employee_id
     WHERE e.is_active = 1
     ORDER BY e.name`
  ).all()
  return c.json({ success: true, data: results })
})

// GET /api/employees/:id — single employee
app.get('/api/employees/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const employee = await DB.prepare(
    `SELECT e.*, 
      CASE WHEN s.id IS NOT NULL THEN 1 ELSE 0 END as is_clocked_in,
      s.clock_in as session_start
     FROM employees e
     LEFT JOIN active_sessions s ON e.id = s.employee_id
     WHERE e.id = ?`
  ).bind(id).first()
  if (!employee) return c.json({ success: false, error: 'Employee not found' }, 404)
  return c.json({ success: true, data: employee })
})

// POST /api/employees — create employee
app.post('/api/employees', async (c) => {
  const { DB } = c.env
  const body = await c.req.json<{
    name: string; email?: string; department?: string; position?: string; pin?: string
  }>()
  if (!body.name?.trim()) {
    return c.json({ success: false, error: 'Name is required' }, 400)
  }
  const result = await DB.prepare(
    `INSERT INTO employees (name, email, department, position, pin) VALUES (?, ?, ?, ?, ?)`
  ).bind(body.name.trim(), body.email || null, body.department || null, body.position || null, body.pin || null).run()
  return c.json({ success: true, data: { id: result.meta.last_row_id, ...body } }, 201)
})

// PUT /api/employees/:id — update employee
app.put('/api/employees/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const body = await c.req.json<{
    name?: string; email?: string; department?: string; position?: string; pin?: string; is_active?: number
  }>()
  await DB.prepare(
    `UPDATE employees SET name=COALESCE(?,name), email=COALESCE(?,email), department=COALESCE(?,department),
     position=COALESCE(?,position), pin=COALESCE(?,pin), is_active=COALESCE(?,is_active) WHERE id=?`
  ).bind(body.name||null, body.email||null, body.department||null, body.position||null, body.pin||null, body.is_active??null, id).run()
  return c.json({ success: true })
})

// DELETE /api/employees/:id — deactivate employee
app.delete('/api/employees/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  await DB.prepare(`UPDATE employees SET is_active = 0 WHERE id = ?`).bind(id).run()
  return c.json({ success: true })
})

// ═══════════════════════════════════════════════════════════════════════════════
// CLOCK IN / OUT API
// ═══════════════════════════════════════════════════════════════════════════════

// POST /api/clock/in — clock an employee in
app.post('/api/clock/in', async (c) => {
  const { DB } = c.env
  const body = await c.req.json<{ employee_id: number }>()
  const { employee_id } = body

  // Check if already clocked in
  const existing = await DB.prepare(
    `SELECT id FROM active_sessions WHERE employee_id = ?`
  ).bind(employee_id).first()
  if (existing) {
    return c.json({ success: false, error: 'Employee is already clocked in' }, 400)
  }

  const now = new Date().toISOString()
  await DB.prepare(
    `INSERT INTO active_sessions (employee_id, clock_in) VALUES (?, ?)`
  ).bind(employee_id, now).run()

  return c.json({ success: true, data: { employee_id, clock_in: now } })
})

// POST /api/clock/out — clock an employee out
app.post('/api/clock/out', async (c) => {
  const { DB } = c.env
  const body = await c.req.json<{ employee_id: number; notes?: string }>()
  const { employee_id, notes } = body

  const session = await DB.prepare(
    `SELECT * FROM active_sessions WHERE employee_id = ?`
  ).bind(employee_id).first<{ id: number; employee_id: number; clock_in: string }>()

  if (!session) {
    return c.json({ success: false, error: 'Employee is not clocked in' }, 400)
  }

  const now = new Date().toISOString()
  const clockIn = new Date(session.clock_in)
  const clockOut = new Date(now)
  const totalMinutes = Math.round((clockOut.getTime() - clockIn.getTime()) / 60000)

  // Save time entry
  const result = await DB.prepare(
    `INSERT INTO time_entries (employee_id, clock_in, clock_out, total_minutes, entry_type, notes)
     VALUES (?, ?, ?, ?, 'clock', ?)`
  ).bind(employee_id, session.clock_in, now, totalMinutes, notes || null).run()

  // Remove active session
  await DB.prepare(`DELETE FROM active_sessions WHERE employee_id = ?`).bind(employee_id).run()

  return c.json({
    success: true,
    data: {
      id: result.meta.last_row_id,
      employee_id,
      clock_in: session.clock_in,
      clock_out: now,
      total_minutes: totalMinutes
    }
  })
})

// GET /api/clock/status — get all currently clocked-in employees
app.get('/api/clock/status', async (c) => {
  const { DB } = c.env
  const { results } = await DB.prepare(
    `SELECT s.*, e.name, e.department, e.position
     FROM active_sessions s
     JOIN employees e ON s.employee_id = e.id
     ORDER BY s.clock_in ASC`
  ).all()
  return c.json({ success: true, data: results })
})

// ═══════════════════════════════════════════════════════════════════════════════
// TIME ENTRIES API
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/entries — list entries (with filters)
app.get('/api/entries', async (c) => {
  const { DB } = c.env
  const employeeId = c.req.query('employee_id')
  const dateFrom = c.req.query('date_from')
  const dateTo = c.req.query('date_to')
  const page = parseInt(c.req.query('page') || '1')
  const limit = parseInt(c.req.query('limit') || '50')
  const offset = (page - 1) * limit

  let query = `SELECT t.*, e.name as employee_name, e.department
               FROM time_entries t
               JOIN employees e ON t.employee_id = e.id
               WHERE 1=1`
  const params: (string | number)[] = []

  if (employeeId) { query += ` AND t.employee_id = ?`; params.push(employeeId) }
  if (dateFrom)   { query += ` AND date(t.clock_in) >= date(?)`; params.push(dateFrom) }
  if (dateTo)     { query += ` AND date(t.clock_in) <= date(?)`; params.push(dateTo) }

  // Get total count
  const countQuery = query.replace(
    `SELECT t.*, e.name as employee_name, e.department`,
    `SELECT COUNT(*) as total`
  )
  const countResult = await DB.prepare(countQuery).bind(...params).first<{ total: number }>()

  query += ` ORDER BY t.clock_in DESC LIMIT ? OFFSET ?`
  params.push(limit, offset)

  const { results } = await DB.prepare(query).bind(...params).all()
  return c.json({
    success: true,
    data: results,
    pagination: {
      total: countResult?.total || 0,
      page,
      limit,
      pages: Math.ceil((countResult?.total || 0) / limit)
    }
  })
})

// GET /api/entries/:id — single entry
app.get('/api/entries/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const entry = await DB.prepare(
    `SELECT t.*, e.name as employee_name FROM time_entries t
     JOIN employees e ON t.employee_id = e.id WHERE t.id = ?`
  ).bind(id).first()
  if (!entry) return c.json({ success: false, error: 'Entry not found' }, 404)
  return c.json({ success: true, data: entry })
})

// POST /api/entries — manually add entry
app.post('/api/entries', async (c) => {
  const { DB } = c.env
  const body = await c.req.json<{
    employee_id: number; clock_in: string; clock_out?: string; notes?: string
  }>()
  if (!body.employee_id || !body.clock_in) {
    return c.json({ success: false, error: 'employee_id and clock_in are required' }, 400)
  }

  let totalMinutes: number | null = null
  if (body.clock_out) {
    totalMinutes = Math.round(
      (new Date(body.clock_out).getTime() - new Date(body.clock_in).getTime()) / 60000
    )
  }

  const result = await DB.prepare(
    `INSERT INTO time_entries (employee_id, clock_in, clock_out, total_minutes, entry_type, notes)
     VALUES (?, ?, ?, ?, 'manual', ?)`
  ).bind(body.employee_id, body.clock_in, body.clock_out || null, totalMinutes, body.notes || null).run()

  return c.json({ success: true, data: { id: result.meta.last_row_id, ...body, total_minutes: totalMinutes } }, 201)
})

// PUT /api/entries/:id — update entry
app.put('/api/entries/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  const body = await c.req.json<{
    clock_in?: string; clock_out?: string; notes?: string
  }>()

  let totalMinutes: number | null = null
  if (body.clock_in && body.clock_out) {
    totalMinutes = Math.round(
      (new Date(body.clock_out).getTime() - new Date(body.clock_in).getTime()) / 60000
    )
  }

  await DB.prepare(
    `UPDATE time_entries SET clock_in=COALESCE(?,clock_in), clock_out=COALESCE(?,clock_out),
     total_minutes=COALESCE(?,total_minutes), notes=COALESCE(?,notes), entry_type='manual',
     updated_at=CURRENT_TIMESTAMP WHERE id=?`
  ).bind(body.clock_in||null, body.clock_out||null, totalMinutes, body.notes||null, id).run()

  return c.json({ success: true })
})

// DELETE /api/entries/:id — delete entry
app.delete('/api/entries/:id', async (c) => {
  const { DB } = c.env
  const id = c.req.param('id')
  await DB.prepare(`DELETE FROM time_entries WHERE id = ?`).bind(id).run()
  return c.json({ success: true })
})

// ═══════════════════════════════════════════════════════════════════════════════
// REPORTS & SUMMARY API
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/reports/summary — total hours per employee (with date filters)
app.get('/api/reports/summary', async (c) => {
  const { DB } = c.env
  const dateFrom = c.req.query('date_from')
  const dateTo = c.req.query('date_to')
  const employeeId = c.req.query('employee_id')

  let query = `SELECT e.id, e.name, e.department, e.position,
    COUNT(t.id) as total_shifts,
    SUM(COALESCE(t.total_minutes, 0)) as total_minutes,
    ROUND(SUM(COALESCE(t.total_minutes, 0)) / 60.0, 2) as total_hours,
    MIN(date(t.clock_in)) as first_entry,
    MAX(date(t.clock_in)) as last_entry
   FROM employees e
   LEFT JOIN time_entries t ON e.id = t.employee_id`

  const conditions: string[] = ['e.is_active = 1']
  const params: (string | number)[] = []

  if (dateFrom)   { conditions.push(`date(t.clock_in) >= date(?)`); params.push(dateFrom) }
  if (dateTo)     { conditions.push(`date(t.clock_in) <= date(?)`); params.push(dateTo) }
  if (employeeId) { conditions.push(`e.id = ?`); params.push(employeeId) }

  if (conditions.length) query += ` WHERE ` + conditions.join(' AND ')
  query += ` GROUP BY e.id ORDER BY e.name`

  const { results } = await DB.prepare(query).bind(...params).all()
  return c.json({ success: true, data: results })
})

// GET /api/reports/daily — daily breakdown
app.get('/api/reports/daily', async (c) => {
  const { DB } = c.env
  const employeeId = c.req.query('employee_id')
  const dateFrom = c.req.query('date_from')
  const dateTo = c.req.query('date_to')

  let query = `SELECT e.name as employee_name, e.department,
    date(t.clock_in) as work_date,
    COUNT(t.id) as shifts,
    SUM(COALESCE(t.total_minutes, 0)) as total_minutes,
    ROUND(SUM(COALESCE(t.total_minutes, 0)) / 60.0, 2) as total_hours
   FROM time_entries t
   JOIN employees e ON t.employee_id = e.id
   WHERE 1=1`

  const params: (string | number)[] = []
  if (employeeId) { query += ` AND t.employee_id = ?`; params.push(employeeId) }
  if (dateFrom)   { query += ` AND date(t.clock_in) >= date(?)`; params.push(dateFrom) }
  if (dateTo)     { query += ` AND date(t.clock_in) <= date(?)`; params.push(dateTo) }
  query += ` GROUP BY e.id, date(t.clock_in) ORDER BY work_date DESC, e.name`

  const { results } = await DB.prepare(query).bind(...params).all()
  return c.json({ success: true, data: results })
})

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORT API
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/export/csv — export entries as CSV
app.get('/api/export/csv', async (c) => {
  const { DB } = c.env
  const employeeId = c.req.query('employee_id')
  const dateFrom = c.req.query('date_from')
  const dateTo = c.req.query('date_to')
  const type = c.req.query('type') || 'entries' // 'entries' or 'summary'

  if (type === 'summary') {
    let query = `SELECT e.name, e.department, e.position,
      COUNT(t.id) as total_shifts,
      SUM(COALESCE(t.total_minutes, 0)) as total_minutes,
      ROUND(SUM(COALESCE(t.total_minutes, 0)) / 60.0, 2) as total_hours
     FROM employees e
     LEFT JOIN time_entries t ON e.id = t.employee_id
     WHERE e.is_active = 1`
    const params: (string | number)[] = []
    if (dateFrom)   { query += ` AND date(t.clock_in) >= date(?)`; params.push(dateFrom) }
    if (dateTo)     { query += ` AND date(t.clock_in) <= date(?)`; params.push(dateTo) }
    if (employeeId) { query += ` AND e.id = ?`; params.push(employeeId) }
    query += ` GROUP BY e.id ORDER BY e.name`

    const { results } = await DB.prepare(query).bind(...params).all<Record<string, unknown>>()

    const header = 'Employee Name,Department,Position,Total Shifts,Total Minutes,Total Hours\n'
    const rows = results.map(r =>
      `"${r.name}","${r.department || ''}","${r.position || ''}",${r.total_shifts},${r.total_minutes},${r.total_hours}`
    ).join('\n')

    return new Response(header + rows, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="hours_summary.csv"'
      }
    })
  }

  // Detailed entries CSV
  let query = `SELECT e.name as employee_name, e.department, t.clock_in, t.clock_out,
    t.total_minutes, ROUND(t.total_minutes / 60.0, 2) as total_hours, t.entry_type, t.notes
   FROM time_entries t
   JOIN employees e ON t.employee_id = e.id
   WHERE 1=1`
  const params: (string | number)[] = []
  if (employeeId) { query += ` AND t.employee_id = ?`; params.push(employeeId) }
  if (dateFrom)   { query += ` AND date(t.clock_in) >= date(?)`; params.push(dateFrom) }
  if (dateTo)     { query += ` AND date(t.clock_in) <= date(?)`; params.push(dateTo) }
  query += ` ORDER BY t.clock_in DESC`

  const { results } = await DB.prepare(query).bind(...params).all<Record<string, unknown>>()

  const header = 'Employee Name,Department,Clock In,Clock Out,Total Minutes,Total Hours,Entry Type,Notes\n'
  const rows = results.map(r =>
    `"${r.employee_name}","${r.department || ''}","${r.clock_in}","${r.clock_out || ''}",${r.total_minutes || ''},${r.total_hours || ''},"${r.entry_type}","${r.notes || ''}"`
  ).join('\n')

  return new Response(header + rows, {
    headers: {
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="time_entries.csv"'
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN APP (SPA)
// ═══════════════════════════════════════════════════════════════════════════════

app.get('*', (c) => {
  return c.html(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>TimeTrack Pro — Employee Time Clock</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.5.0/css/all.min.css"/>
  <script src="https://cdn.jsdelivr.net/npm/axios@1.6.0/dist/axios.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/dayjs@1.11.10/dayjs.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/dayjs@1.11.10/plugin/duration.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/dayjs@1.11.10/plugin/relativeTime.js"></script>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap');
    * { font-family: 'Inter', sans-serif; }
    .tab-active { background: linear-gradient(135deg, #6366f1, #8b5cf6); color: white; }
    .card-hover { transition: all 0.2s ease; }
    .card-hover:hover { transform: translateY(-2px); box-shadow: 0 10px 25px rgba(0,0,0,0.12); }
    .clock-ring { background: conic-gradient(#6366f1 var(--progress, 0%), #e5e7eb 0%); }
    .status-badge { animation: pulse 2s infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.6} }
    .modal-bg { backdrop-filter: blur(4px); }
    ::-webkit-scrollbar { width: 6px; } 
    ::-webkit-scrollbar-track { background: #f1f5f9; }
    ::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 3px; }
    .gradient-text { background: linear-gradient(135deg, #6366f1, #8b5cf6); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    .btn-primary { background: linear-gradient(135deg, #6366f1, #8b5cf6); transition: all 0.2s; }
    .btn-primary:hover { opacity: 0.9; transform: translateY(-1px); box-shadow: 0 4px 12px rgba(99,102,241,0.4); }
    .btn-danger { background: linear-gradient(135deg, #ef4444, #dc2626); transition: all 0.2s; }
    .btn-danger:hover { opacity: 0.9; transform: translateY(-1px); }
    .sidebar-item { transition: all 0.15s ease; }
    .sidebar-item:hover { background: rgba(99,102,241,0.08); }
    .sidebar-active { background: rgba(99,102,241,0.15); border-left: 3px solid #6366f1; }
    @media print {
      .no-print { display: none !important; }
      body { background: white !important; }
    }
  </style>
</head>
<body class="bg-slate-50 min-h-screen">

<!-- ── App Shell ─────────────────────────────────────────────────────────── -->
<div id="app" class="flex h-screen overflow-hidden">

  <!-- Sidebar -->
  <aside class="no-print w-64 bg-white border-r border-slate-200 flex flex-col shadow-sm" id="sidebar">
    <div class="p-5 border-b border-slate-100">
      <div class="flex items-center gap-3">
        <div class="w-9 h-9 rounded-xl btn-primary flex items-center justify-center">
          <i class="fas fa-clock text-white text-sm"></i>
        </div>
        <div>
          <h1 class="font-bold text-slate-800 text-sm leading-tight">TimeTrack Pro</h1>
          <p class="text-xs text-slate-400">Employee Time Clock</p>
        </div>
      </div>
    </div>

    <nav class="flex-1 p-3 space-y-1 overflow-y-auto">
      <button onclick="showTab('dashboard')" id="nav-dashboard"
        class="sidebar-item sidebar-active w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left text-sm font-medium text-slate-700">
        <i class="fas fa-gauge-high w-4 text-indigo-500"></i> Dashboard
      </button>
      <button onclick="showTab('clockin')" id="nav-clockin"
        class="sidebar-item w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left text-sm font-medium text-slate-700">
        <i class="fas fa-fingerprint w-4 text-indigo-500"></i> Clock In / Out
      </button>
      <button onclick="showTab('employees')" id="nav-employees"
        class="sidebar-item w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left text-sm font-medium text-slate-700">
        <i class="fas fa-users w-4 text-indigo-500"></i> Employees
      </button>
      <button onclick="showTab('timelog')" id="nav-timelog"
        class="sidebar-item w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left text-sm font-medium text-slate-700">
        <i class="fas fa-list-check w-4 text-indigo-500"></i> Time Log
      </button>
      <button onclick="showTab('reports')" id="nav-reports"
        class="sidebar-item w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left text-sm font-medium text-slate-700">
        <i class="fas fa-chart-bar w-4 text-indigo-500"></i> Reports
      </button>
      <button onclick="showTab('export')" id="nav-export"
        class="sidebar-item w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left text-sm font-medium text-slate-700">
        <i class="fas fa-file-export w-4 text-indigo-500"></i> Export Data
      </button>
    </nav>

    <!-- Live clock in sidebar -->
    <div class="p-4 border-t border-slate-100 bg-slate-50 rounded-b-none">
      <div class="text-center">
        <div id="sidebar-time" class="text-2xl font-bold text-slate-800 tabular-nums"></div>
        <div id="sidebar-date" class="text-xs text-slate-400 mt-0.5"></div>
      </div>
    </div>
  </aside>

  <!-- Main content -->
  <main class="flex-1 overflow-y-auto">
    <!-- Top bar -->
    <header class="no-print sticky top-0 z-10 bg-white border-b border-slate-200 px-6 py-3 flex items-center justify-between shadow-sm">
      <div class="flex items-center gap-3">
        <button onclick="toggleSidebar()" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors">
          <i class="fas fa-bars"></i>
        </button>
        <h2 id="page-title" class="font-semibold text-slate-700 text-base">Dashboard</h2>
      </div>
      <div class="flex items-center gap-2">
        <div id="active-badge" class="hidden items-center gap-1.5 bg-green-50 text-green-700 border border-green-200 text-xs font-medium px-3 py-1.5 rounded-full">
          <span class="w-2 h-2 bg-green-500 rounded-full status-badge inline-block"></span>
          <span id="active-count">0</span> Active
        </div>
        <button onclick="showAddEntryModal()" class="btn-primary text-white text-xs font-semibold px-4 py-2 rounded-lg flex items-center gap-2">
          <i class="fas fa-plus"></i> Add Entry
        </button>
      </div>
    </header>

    <!-- ── DASHBOARD ──────────────────────────────────────────────────────── -->
    <div id="tab-dashboard" class="p-6 space-y-6">
      <!-- Stats row -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="card-hover bg-white rounded-2xl p-5 shadow-sm border border-slate-100">
          <div class="flex items-center justify-between mb-3">
            <div class="w-10 h-10 bg-indigo-50 rounded-xl flex items-center justify-center">
              <i class="fas fa-users text-indigo-500"></i>
            </div>
            <span class="text-xs text-slate-400 font-medium">Total</span>
          </div>
          <div id="stat-employees" class="text-3xl font-bold text-slate-800">—</div>
          <div class="text-xs text-slate-500 mt-1">Employees</div>
        </div>
        <div class="card-hover bg-white rounded-2xl p-5 shadow-sm border border-slate-100">
          <div class="flex items-center justify-between mb-3">
            <div class="w-10 h-10 bg-green-50 rounded-xl flex items-center justify-center">
              <i class="fas fa-circle-check text-green-500"></i>
            </div>
            <span class="text-xs text-slate-400 font-medium">Now</span>
          </div>
          <div id="stat-active" class="text-3xl font-bold text-slate-800">—</div>
          <div class="text-xs text-slate-500 mt-1">Clocked In</div>
        </div>
        <div class="card-hover bg-white rounded-2xl p-5 shadow-sm border border-slate-100">
          <div class="flex items-center justify-between mb-3">
            <div class="w-10 h-10 bg-blue-50 rounded-xl flex items-center justify-center">
              <i class="fas fa-calendar-day text-blue-500"></i>
            </div>
            <span class="text-xs text-slate-400 font-medium">Today</span>
          </div>
          <div id="stat-today-hours" class="text-3xl font-bold text-slate-800">—</div>
          <div class="text-xs text-slate-500 mt-1">Hours Worked</div>
        </div>
        <div class="card-hover bg-white rounded-2xl p-5 shadow-sm border border-slate-100">
          <div class="flex items-center justify-between mb-3">
            <div class="w-10 h-10 bg-purple-50 rounded-xl flex items-center justify-center">
              <i class="fas fa-calendar-week text-purple-500"></i>
            </div>
            <span class="text-xs text-slate-400 font-medium">This Week</span>
          </div>
          <div id="stat-week-hours" class="text-3xl font-bold text-slate-800">—</div>
          <div class="text-xs text-slate-500 mt-1">Hours Worked</div>
        </div>
      </div>

      <!-- Currently clocked in + recent entries -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <!-- Active now -->
        <div class="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
          <div class="flex items-center justify-between p-5 border-b border-slate-50">
            <h3 class="font-semibold text-slate-700 flex items-center gap-2">
              <i class="fas fa-circle text-green-500 text-xs"></i> Currently Clocked In
            </h3>
            <button onclick="loadDashboard()" class="text-xs text-indigo-500 hover:text-indigo-700">
              <i class="fas fa-refresh"></i> Refresh
            </button>
          </div>
          <div id="active-list" class="divide-y divide-slate-50 max-h-64 overflow-y-auto">
            <div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Loading...</div>
          </div>
        </div>

        <!-- Recent entries -->
        <div class="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
          <div class="flex items-center justify-between p-5 border-b border-slate-50">
            <h3 class="font-semibold text-slate-700 flex items-center gap-2">
              <i class="fas fa-clock text-indigo-500 text-xs"></i> Recent Time Entries
            </h3>
            <button onclick="showTab('timelog')" class="text-xs text-indigo-500 hover:text-indigo-700">View All →</button>
          </div>
          <div id="recent-entries" class="divide-y divide-slate-50 max-h-64 overflow-y-auto">
            <div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Loading...</div>
          </div>
        </div>
      </div>
    </div>

    <!-- ── CLOCK IN/OUT ────────────────────────────────────────────────────── -->
    <div id="tab-clockin" class="hidden p-6">
      <div class="max-w-2xl mx-auto">
        <!-- Big Clock display -->
        <div class="bg-white rounded-3xl shadow-sm border border-slate-100 p-8 text-center mb-6">
          <div id="big-clock" class="text-6xl font-bold text-slate-800 tabular-nums tracking-tight mb-1"></div>
          <div id="big-date" class="text-slate-400 text-base"></div>
        </div>

        <!-- Employee selector + action -->
        <div class="bg-white rounded-2xl shadow-sm border border-slate-100 p-6 space-y-5">
          <h3 class="font-semibold text-slate-700 text-lg flex items-center gap-2">
            <i class="fas fa-fingerprint text-indigo-500"></i> Clock In / Clock Out
          </h3>
          
          <div>
            <label class="block text-sm font-medium text-slate-600 mb-2">Select Employee</label>
            <select id="clock-employee-select"
              class="w-full border border-slate-200 rounded-xl px-4 py-3 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:bg-white transition-all">
              <option value="">— Choose employee —</option>
            </select>
          </div>

          <div id="clock-status-display" class="hidden p-4 rounded-xl bg-slate-50 border border-slate-200">
            <div class="flex items-center gap-3">
              <div id="clock-status-icon" class="w-10 h-10 rounded-full flex items-center justify-center"></div>
              <div>
                <div id="clock-status-text" class="font-semibold text-slate-700"></div>
                <div id="clock-status-sub" class="text-xs text-slate-400"></div>
              </div>
            </div>
          </div>

          <div>
            <label class="block text-sm font-medium text-slate-600 mb-2">Notes (optional)</label>
            <input type="text" id="clock-notes" placeholder="Add any notes for this session…"
              class="w-full border border-slate-200 rounded-xl px-4 py-3 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:bg-white transition-all"/>
          </div>

          <div class="flex gap-3">
            <button onclick="handleClockIn()"
              class="flex-1 btn-primary text-white font-semibold py-3.5 rounded-xl flex items-center justify-center gap-2 text-sm">
              <i class="fas fa-play-circle"></i> Clock In
            </button>
            <button onclick="handleClockOut()"
              class="flex-1 btn-danger text-white font-semibold py-3.5 rounded-xl flex items-center justify-center gap-2 text-sm">
              <i class="fas fa-stop-circle"></i> Clock Out
            </button>
          </div>

          <div id="clock-message" class="hidden text-center text-sm font-medium py-2 rounded-xl px-4"></div>
        </div>

        <!-- Quick clock buttons for all employees -->
        <div class="bg-white rounded-2xl shadow-sm border border-slate-100 p-6 mt-4">
          <h3 class="font-semibold text-slate-700 mb-4 flex items-center gap-2">
            <i class="fas fa-users text-indigo-400"></i> Quick Clock — All Employees
          </h3>
          <div id="quick-clock-list" class="space-y-2"></div>
        </div>
      </div>
    </div>

    <!-- ── EMPLOYEES ──────────────────────────────────────────────────────── -->
    <div id="tab-employees" class="hidden p-6">
      <div class="flex items-center justify-between mb-5">
        <h3 class="font-semibold text-slate-700 text-lg">Employee Directory</h3>
        <button onclick="showAddEmployeeModal()"
          class="btn-primary text-white text-sm font-semibold px-4 py-2 rounded-xl flex items-center gap-2">
          <i class="fas fa-plus"></i> Add Employee
        </button>
      </div>

      <div class="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
        <div class="p-4 border-b border-slate-50 flex items-center gap-3">
          <div class="relative flex-1">
            <i class="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-sm"></i>
            <input type="text" id="employee-search" placeholder="Search employees…" oninput="filterEmployees()"
              class="w-full border border-slate-200 rounded-xl pl-9 pr-4 py-2.5 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:bg-white transition-all"/>
          </div>
        </div>
        <div id="employees-table" class="overflow-x-auto">
          <div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Loading…</div>
        </div>
      </div>
    </div>

    <!-- ── TIME LOG ───────────────────────────────────────────────────────── -->
    <div id="tab-timelog" class="hidden p-6">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-5">
        <h3 class="font-semibold text-slate-700 text-lg">Time Log</h3>
        <div class="flex flex-wrap items-center gap-2">
          <select id="log-employee-filter"
            class="border border-slate-200 rounded-xl px-3 py-2 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
            <option value="">All Employees</option>
          </select>
          <input type="date" id="log-date-from"
            class="border border-slate-200 rounded-xl px-3 py-2 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
          <input type="date" id="log-date-to"
            class="border border-slate-200 rounded-xl px-3 py-2 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
          <button onclick="loadTimelog()"
            class="btn-primary text-white text-sm font-semibold px-4 py-2 rounded-xl flex items-center gap-2">
            <i class="fas fa-filter"></i> Filter
          </button>
        </div>
      </div>

      <div class="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
        <div id="timelog-table" class="overflow-x-auto">
          <div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Loading…</div>
        </div>
        <div id="timelog-pagination" class="p-4 border-t border-slate-50 flex items-center justify-between text-sm text-slate-500"></div>
      </div>
    </div>

    <!-- ── REPORTS ────────────────────────────────────────────────────────── -->
    <div id="tab-reports" class="hidden p-6">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-5">
        <h3 class="font-semibold text-slate-700 text-lg">Hours Summary Report</h3>
        <div class="flex flex-wrap items-center gap-2">
          <select id="report-employee-filter"
            class="border border-slate-200 rounded-xl px-3 py-2 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
            <option value="">All Employees</option>
          </select>
          <input type="date" id="report-date-from"
            class="border border-slate-200 rounded-xl px-3 py-2 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
          <input type="date" id="report-date-to"
            class="border border-slate-200 rounded-xl px-3 py-2 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
          <button onclick="loadReports()"
            class="btn-primary text-white text-sm font-semibold px-4 py-2 rounded-xl flex items-center gap-2">
            <i class="fas fa-chart-bar"></i> Generate
          </button>
        </div>
      </div>

      <!-- Summary cards -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6" id="report-summary-cards"></div>

      <div class="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
        <div id="reports-table" class="overflow-x-auto">
          <div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Loading…</div>
        </div>
      </div>
    </div>

    <!-- ── EXPORT ─────────────────────────────────────────────────────────── -->
    <div id="tab-export" class="hidden p-6">
      <div class="max-w-2xl mx-auto space-y-5">
        <h3 class="font-semibold text-slate-700 text-lg mb-1">Export Data</h3>
        <p class="text-sm text-slate-500">Download your time tracking data in multiple formats.</p>

        <!-- Filters -->
        <div class="bg-white rounded-2xl shadow-sm border border-slate-100 p-6 space-y-4">
          <h4 class="font-medium text-slate-700 flex items-center gap-2">
            <i class="fas fa-filter text-indigo-400"></i> Filter Options
          </h4>
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-medium text-slate-500 mb-1.5">Employee</label>
              <select id="export-employee"
                class="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
                <option value="">All Employees</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-medium text-slate-500 mb-1.5">Report Type</label>
              <select id="export-type"
                class="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300">
                <option value="entries">Detailed Entries</option>
                <option value="summary">Summary by Employee</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-medium text-slate-500 mb-1.5">From Date</label>
              <input type="date" id="export-date-from"
                class="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
            </div>
            <div>
              <label class="block text-xs font-medium text-slate-500 mb-1.5">To Date</label>
              <input type="date" id="export-date-to"
                class="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
            </div>
          </div>
        </div>

        <!-- Export buttons -->
        <div class="grid grid-cols-1 gap-4">
          <div class="card-hover bg-white rounded-2xl shadow-sm border border-slate-100 p-5 flex items-center justify-between">
            <div class="flex items-center gap-4">
              <div class="w-12 h-12 bg-green-50 rounded-xl flex items-center justify-center">
                <i class="fas fa-file-csv text-green-600 text-xl"></i>
              </div>
              <div>
                <div class="font-semibold text-slate-700">CSV Export</div>
                <div class="text-sm text-slate-400">Comma-separated values — opens in Excel, Google Sheets</div>
              </div>
            </div>
            <button onclick="exportCSV()"
              class="btn-primary text-white text-sm font-semibold px-5 py-2.5 rounded-xl flex items-center gap-2 whitespace-nowrap">
              <i class="fas fa-download"></i> Download CSV
            </button>
          </div>

          <div class="card-hover bg-white rounded-2xl shadow-sm border border-slate-100 p-5 flex items-center justify-between">
            <div class="flex items-center gap-4">
              <div class="w-12 h-12 bg-blue-50 rounded-xl flex items-center justify-center">
                <i class="fas fa-table text-blue-600 text-xl"></i>
              </div>
              <div>
                <div class="font-semibold text-slate-700">Excel Export</div>
                <div class="text-sm text-slate-400">Excel-compatible format (.xlsx via CSV)</div>
              </div>
            </div>
            <button onclick="exportExcel()"
              class="bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold px-5 py-2.5 rounded-xl flex items-center gap-2 whitespace-nowrap transition-all">
              <i class="fas fa-file-excel"></i> Download Excel
            </button>
          </div>

          <div class="card-hover bg-white rounded-2xl shadow-sm border border-slate-100 p-5 flex items-center justify-between">
            <div class="flex items-center gap-4">
              <div class="w-12 h-12 bg-red-50 rounded-xl flex items-center justify-center">
                <i class="fas fa-file-pdf text-red-500 text-xl"></i>
              </div>
              <div>
                <div class="font-semibold text-slate-700">PDF Report</div>
                <div class="text-sm text-slate-400">Print-ready report — use browser Print to PDF</div>
              </div>
            </div>
            <button onclick="exportPDF()"
              class="bg-red-500 hover:bg-red-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl flex items-center gap-2 whitespace-nowrap transition-all">
              <i class="fas fa-print"></i> Print / PDF
            </button>
          </div>
        </div>

        <!-- Print preview area -->
        <div id="print-area" class="hidden bg-white rounded-2xl shadow-sm border border-slate-100 p-6">
          <div class="flex items-center justify-between mb-4">
            <h4 class="font-semibold text-slate-700">Print Preview</h4>
            <button onclick="window.print()" class="btn-primary text-white text-sm font-semibold px-4 py-2 rounded-xl flex items-center gap-2">
              <i class="fas fa-print"></i> Print
            </button>
          </div>
          <div id="print-content"></div>
        </div>
      </div>
    </div>
  </main>
</div>

<!-- ═══════════════════════════════════════════════════════════════════════════
     MODALS
═══════════════════════════════════════════════════════════════════════════ -->

<!-- Add / Edit Employee Modal -->
<div id="modal-employee" class="hidden fixed inset-0 bg-black/40 modal-bg z-50 flex items-center justify-center p-4">
  <div class="bg-white rounded-2xl shadow-2xl w-full max-w-md animate-in">
    <div class="flex items-center justify-between p-6 border-b border-slate-100">
      <h3 id="modal-employee-title" class="font-bold text-slate-800 text-lg">Add Employee</h3>
      <button onclick="closeModal('modal-employee')" class="text-slate-400 hover:text-slate-600 w-8 h-8 rounded-lg hover:bg-slate-100 flex items-center justify-center">
        <i class="fas fa-times"></i>
      </button>
    </div>
    <form id="employee-form" class="p-6 space-y-4" onsubmit="saveEmployee(event)">
      <input type="hidden" id="emp-id"/>
      <div class="grid grid-cols-2 gap-4">
        <div class="col-span-2">
          <label class="block text-xs font-medium text-slate-500 mb-1.5">Full Name *</label>
          <input type="text" id="emp-name" required placeholder="Jane Doe"
            class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
        <div class="col-span-2">
          <label class="block text-xs font-medium text-slate-500 mb-1.5">Email</label>
          <input type="email" id="emp-email" placeholder="jane@company.com"
            class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-500 mb-1.5">Department</label>
          <input type="text" id="emp-department" placeholder="Engineering"
            class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-500 mb-1.5">Position</label>
          <input type="text" id="emp-position" placeholder="Software Engineer"
            class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
        <div class="col-span-2">
          <label class="block text-xs font-medium text-slate-500 mb-1.5">PIN (optional)</label>
          <input type="text" id="emp-pin" placeholder="4-digit PIN" maxlength="4"
            class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
      </div>
      <div class="flex gap-3 pt-2">
        <button type="button" onclick="closeModal('modal-employee')"
          class="flex-1 border border-slate-200 text-slate-600 font-medium py-2.5 rounded-xl text-sm hover:bg-slate-50 transition-colors">
          Cancel
        </button>
        <button type="submit" class="flex-1 btn-primary text-white font-semibold py-2.5 rounded-xl text-sm">
          Save Employee
        </button>
      </div>
    </form>
  </div>
</div>

<!-- Add / Edit Time Entry Modal -->
<div id="modal-entry" class="hidden fixed inset-0 bg-black/40 modal-bg z-50 flex items-center justify-center p-4">
  <div class="bg-white rounded-2xl shadow-2xl w-full max-w-md">
    <div class="flex items-center justify-between p-6 border-b border-slate-100">
      <h3 id="modal-entry-title" class="font-bold text-slate-800 text-lg">Add Time Entry</h3>
      <button onclick="closeModal('modal-entry')" class="text-slate-400 hover:text-slate-600 w-8 h-8 rounded-lg hover:bg-slate-100 flex items-center justify-center">
        <i class="fas fa-times"></i>
      </button>
    </div>
    <form id="entry-form" class="p-6 space-y-4" onsubmit="saveEntry(event)">
      <input type="hidden" id="entry-id"/>
      <div>
        <label class="block text-xs font-medium text-slate-500 mb-1.5">Employee *</label>
        <select id="entry-employee" required
          class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300 bg-white">
          <option value="">— Select —</option>
        </select>
      </div>
      <div class="grid grid-cols-2 gap-4">
        <div>
          <label class="block text-xs font-medium text-slate-500 mb-1.5">Clock In *</label>
          <input type="datetime-local" id="entry-clockin" required
            class="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-500 mb-1.5">Clock Out</label>
          <input type="datetime-local" id="entry-clockout"
            class="w-full border border-slate-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
        </div>
      </div>
      <div>
        <label class="block text-xs font-medium text-slate-500 mb-1.5">Notes</label>
        <input type="text" id="entry-notes" placeholder="Optional notes…"
          class="w-full border border-slate-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"/>
      </div>
      <div class="flex gap-3 pt-2">
        <button type="button" onclick="closeModal('modal-entry')"
          class="flex-1 border border-slate-200 text-slate-600 font-medium py-2.5 rounded-xl text-sm hover:bg-slate-50 transition-colors">
          Cancel
        </button>
        <button type="submit" class="flex-1 btn-primary text-white font-semibold py-2.5 rounded-xl text-sm">
          Save Entry
        </button>
      </div>
    </form>
  </div>
</div>

<!-- Delete Confirm Modal -->
<div id="modal-confirm" class="hidden fixed inset-0 bg-black/40 modal-bg z-50 flex items-center justify-center p-4">
  <div class="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 text-center">
    <div class="w-14 h-14 bg-red-50 rounded-full flex items-center justify-center mx-auto mb-4">
      <i class="fas fa-triangle-exclamation text-red-500 text-2xl"></i>
    </div>
    <h3 class="font-bold text-slate-800 text-lg mb-2">Confirm Delete</h3>
    <p id="confirm-msg" class="text-sm text-slate-500 mb-5">Are you sure? This action cannot be undone.</p>
    <div class="flex gap-3">
      <button onclick="closeModal('modal-confirm')"
        class="flex-1 border border-slate-200 text-slate-600 font-medium py-2.5 rounded-xl text-sm hover:bg-slate-50 transition-colors">
        Cancel
      </button>
      <button id="confirm-btn" class="flex-1 btn-danger text-white font-semibold py-2.5 rounded-xl text-sm">
        Delete
      </button>
    </div>
  </div>
</div>

<!-- Toast notification -->
<div id="toast" class="hidden fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3.5 rounded-2xl shadow-2xl text-white text-sm font-medium max-w-xs">
  <i id="toast-icon" class="fas fa-circle-check text-lg"></i>
  <span id="toast-msg"></span>
</div>

<script>
dayjs.extend(dayjs_plugin_duration)
dayjs.extend(dayjs_plugin_relativeTime)

// ── State ──────────────────────────────────────────────────────────────────
let employees = []
let currentPage = 1
let confirmCallback = null

// ── Clock tick ────────────────────────────────────────────────────────────
function updateClocks() {
  const now = dayjs()
  const timeStr = now.format('HH:mm:ss')
  const dateStr = now.format('dddd, MMMM D, YYYY')
  const el1 = document.getElementById('sidebar-time')
  const el2 = document.getElementById('big-clock')
  const el3 = document.getElementById('big-date')
  const el4 = document.getElementById('sidebar-date')
  if (el1) el1.textContent = timeStr
  if (el2) el2.textContent = timeStr
  if (el3) el3.textContent = dateStr
  if (el4) el4.textContent = now.format('ddd, MMM D')
}
setInterval(updateClocks, 1000)
updateClocks()

// ── Toast ─────────────────────────────────────────────────────────────────
function showToast(msg, type = 'success') {
  const t = document.getElementById('toast')
  const icon = document.getElementById('toast-icon')
  const msgEl = document.getElementById('toast-msg')
  msgEl.textContent = msg
  t.className = t.className.replace(/bg-\S+/g, '')
  if (type === 'success') {
    t.classList.add('bg-emerald-600')
    icon.className = 'fas fa-circle-check text-lg'
  } else if (type === 'error') {
    t.classList.add('bg-red-500')
    icon.className = 'fas fa-circle-xmark text-lg'
  } else {
    t.classList.add('bg-slate-700')
    icon.className = 'fas fa-circle-info text-lg'
  }
  t.classList.remove('hidden')
  t.classList.add('flex')
  setTimeout(() => { t.classList.add('hidden'); t.classList.remove('flex') }, 3500)
}

// ── Navigation ────────────────────────────────────────────────────────────
const tabTitles = {
  dashboard: 'Dashboard', clockin: 'Clock In / Out',
  employees: 'Employees', timelog: 'Time Log',
  reports: 'Reports', export: 'Export Data'
}

function showTab(tab) {
  document.querySelectorAll('[id^="tab-"]').forEach(el => el.classList.add('hidden'))
  document.querySelectorAll('[id^="nav-"]').forEach(el => {
    el.classList.remove('sidebar-active')
  })
  document.getElementById('tab-' + tab).classList.remove('hidden')
  document.getElementById('nav-' + tab).classList.add('sidebar-active')
  document.getElementById('page-title').textContent = tabTitles[tab]
  if (tab === 'dashboard') loadDashboard()
  else if (tab === 'clockin') { loadClockPage(); loadQuickClock() }
  else if (tab === 'employees') loadEmployees()
  else if (tab === 'timelog') loadTimelog()
  else if (tab === 'reports') { loadReports(); populateReportFilters() }
  else if (tab === 'export') populateExportFilters()
}

function toggleSidebar() {
  const s = document.getElementById('sidebar')
  s.classList.toggle('hidden')
}

// ── Helpers ───────────────────────────────────────────────────────────────
function fmtDuration(mins) {
  if (!mins && mins !== 0) return '—'
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h > 0 ? \`\${h}h \${m}m\` : \`\${m}m\`
}

function fmtDatetime(dt) {
  if (!dt) return '—'
  return dayjs(dt).format('MMM D, YYYY HH:mm')
}

function fmtDate(dt) {
  if (!dt) return '—'
  return dayjs(dt).format('MMM D, YYYY')
}

function statusBadge(clocked) {
  if (clocked) return '<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-700"><span class="w-1.5 h-1.5 rounded-full bg-green-500 status-badge inline-block"></span>In</span>'
  return '<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-500">Out</span>'
}

function entryTypeBadge(type) {
  if (type === 'manual') return '<span class="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">Manual</span>'
  return '<span class="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-100 text-indigo-700">Clock</span>'
}

// ── API calls ─────────────────────────────────────────────────────────────
async function apiFetch(url, opts = {}) {
  try {
    const res = await axios({ url, ...opts })
    return res.data
  } catch (e) {
    const msg = e.response?.data?.error || e.message || 'Unknown error'
    showToast(msg, 'error')
    throw e
  }
}

// ── Load employees (cached) ───────────────────────────────────────────────
async function fetchEmployees(force = false) {
  if (employees.length && !force) return employees
  const data = await apiFetch('/api/employees')
  employees = data.data || []
  return employees
}

function populateEmployeeSelects(emps) {
  const selects = ['clock-employee-select','log-employee-filter','report-employee-filter','export-employee','entry-employee']
  selects.forEach(id => {
    const el = document.getElementById(id)
    if (!el) return
    const val = el.value
    while (el.options.length > 1) el.remove(1)
    emps.forEach(e => {
      const opt = new Option(e.name + (e.department ? ' – ' + e.department : ''), e.id)
      el.add(opt)
    })
    el.value = val
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD
// ═══════════════════════════════════════════════════════════════════════════
async function loadDashboard() {
  const [emps, status, entries, todayData, weekData] = await Promise.all([
    apiFetch('/api/employees'),
    apiFetch('/api/clock/status'),
    apiFetch('/api/entries?limit=8'),
    apiFetch('/api/reports/summary?date_from=' + dayjs().format('YYYY-MM-DD') + '&date_to=' + dayjs().format('YYYY-MM-DD')),
    apiFetch('/api/reports/summary?date_from=' + dayjs().startOf('week').format('YYYY-MM-DD') + '&date_to=' + dayjs().format('YYYY-MM-DD'))
  ])

  employees = emps.data || []
  populateEmployeeSelects(employees)

  const activeCount = (status.data || []).length
  document.getElementById('stat-employees').textContent = employees.length
  document.getElementById('stat-active').textContent = activeCount

  const badge = document.getElementById('active-badge')
  if (activeCount > 0) {
    badge.classList.remove('hidden'); badge.classList.add('flex')
    document.getElementById('active-count').textContent = activeCount
  } else {
    badge.classList.add('hidden'); badge.classList.remove('flex')
  }

  const todayMinutes = (todayData.data || []).reduce((s, r) => s + (r.total_minutes || 0), 0)
  const weekMinutes = (weekData.data || []).reduce((s, r) => s + (r.total_minutes || 0), 0)
  document.getElementById('stat-today-hours').textContent = (todayMinutes / 60).toFixed(1) + 'h'
  document.getElementById('stat-week-hours').textContent = (weekMinutes / 60).toFixed(1) + 'h'

  // Active list
  const activeList = document.getElementById('active-list')
  if ((status.data || []).length === 0) {
    activeList.innerHTML = '<div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-moon mr-2"></i>No one clocked in right now</div>'
  } else {
    activeList.innerHTML = (status.data || []).map(s => {
      const since = dayjs(s.clock_in)
      const elapsed = dayjs.duration(dayjs().diff(since))
      const hrs = Math.floor(elapsed.asHours())
      const mins = elapsed.minutes()
      return \`<div class="flex items-center justify-between px-5 py-3">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-full btn-primary flex items-center justify-center text-white font-bold text-sm">
            \${s.name.charAt(0)}
          </div>
          <div>
            <div class="font-medium text-slate-700 text-sm">\${s.name}</div>
            <div class="text-xs text-slate-400">\${s.department || '—'} · In since \${since.format('HH:mm')}</div>
          </div>
        </div>
        <div class="text-right">
          <div class="text-sm font-semibold text-indigo-600">\${hrs}h \${mins}m</div>
          <div class="text-xs text-slate-400">elapsed</div>
        </div>
      </div>\`
    }).join('')
  }

  // Recent entries
  const recentEl = document.getElementById('recent-entries')
  if (!(entries.data || []).length) {
    recentEl.innerHTML = '<div class="p-8 text-center text-slate-400 text-sm"><i class="fas fa-inbox mr-2"></i>No entries yet</div>'
  } else {
    recentEl.innerHTML = (entries.data || []).map(e => \`
      <div class="flex items-center justify-between px-5 py-3">
        <div>
          <div class="font-medium text-slate-700 text-sm">\${e.employee_name}</div>
          <div class="text-xs text-slate-400">\${fmtDate(e.clock_in)}</div>
        </div>
        <div class="text-right">
          <div class="text-sm font-semibold text-slate-700">\${fmtDuration(e.total_minutes)}</div>
          \${entryTypeBadge(e.entry_type)}
        </div>
      </div>
    \`).join('')
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CLOCK IN / OUT
// ═══════════════════════════════════════════════════════════════════════════
async function loadClockPage() {
  const emps = await fetchEmployees()
  populateEmployeeSelects(emps)

  const select = document.getElementById('clock-employee-select')
  select.addEventListener('change', async () => {
    const id = select.value
    if (!id) { document.getElementById('clock-status-display').classList.add('hidden'); return }
    const emp = employees.find(e => e.id == id)
    if (!emp) return
    const display = document.getElementById('clock-status-display')
    const icon = document.getElementById('clock-status-icon')
    const text = document.getElementById('clock-status-text')
    const sub = document.getElementById('clock-status-sub')
    display.classList.remove('hidden')
    if (emp.is_clocked_in) {
      icon.className = 'w-10 h-10 rounded-full bg-green-100 flex items-center justify-center'
      icon.innerHTML = '<i class="fas fa-circle-check text-green-600"></i>'
      text.textContent = emp.name + ' is currently clocked IN'
      text.className = 'font-semibold text-green-700'
      sub.textContent = 'Since ' + fmtDatetime(emp.session_start)
    } else {
      icon.className = 'w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center'
      icon.innerHTML = '<i class="fas fa-circle-xmark text-slate-400"></i>'
      text.textContent = emp.name + ' is currently clocked OUT'
      text.className = 'font-semibold text-slate-600'
      sub.textContent = 'Ready to clock in'
    }
  })
}

async function loadQuickClock() {
  const emps = await fetchEmployees(true)
  const container = document.getElementById('quick-clock-list')
  container.innerHTML = emps.map(e => \`
    <div class="flex items-center justify-between p-3 rounded-xl bg-slate-50 border border-slate-100">
      <div class="flex items-center gap-3">
        <div class="w-8 h-8 rounded-full btn-primary flex items-center justify-center text-white font-bold text-xs">\${e.name.charAt(0)}</div>
        <div>
          <div class="font-medium text-slate-700 text-sm">\${e.name}</div>
          <div class="text-xs text-slate-400">\${e.department || '—'}</div>
        </div>
      </div>
      <div class="flex items-center gap-2">
        \${statusBadge(e.is_clocked_in)}
        \${e.is_clocked_in
          ? \`<button onclick="quickClockOut(\${e.id})" class="btn-danger text-white text-xs font-semibold px-3 py-1.5 rounded-lg">Clock Out</button>\`
          : \`<button onclick="quickClockIn(\${e.id})" class="btn-primary text-white text-xs font-semibold px-3 py-1.5 rounded-lg">Clock In</button>\`
        }
      </div>
    </div>
  \`).join('')
}

async function handleClockIn() {
  const id = document.getElementById('clock-employee-select').value
  const notes = document.getElementById('clock-notes').value
  if (!id) { showToast('Please select an employee', 'error'); return }
  await apiFetch('/api/clock/in', { method: 'POST', data: { employee_id: parseInt(id) } })
  showToast('Clocked in successfully!')
  employees = []
  await loadQuickClock()
  loadClockPage()
  document.getElementById('clock-notes').value = ''
}

async function handleClockOut() {
  const id = document.getElementById('clock-employee-select').value
  const notes = document.getElementById('clock-notes').value
  if (!id) { showToast('Please select an employee', 'error'); return }
  await apiFetch('/api/clock/out', { method: 'POST', data: { employee_id: parseInt(id), notes } })
  showToast('Clocked out successfully!')
  employees = []
  await loadQuickClock()
  loadClockPage()
  document.getElementById('clock-notes').value = ''
}

async function quickClockIn(id) {
  await apiFetch('/api/clock/in', { method: 'POST', data: { employee_id: id } })
  showToast('Clocked in!')
  employees = []
  loadQuickClock()
}

async function quickClockOut(id) {
  await apiFetch('/api/clock/out', { method: 'POST', data: { employee_id: id } })
  showToast('Clocked out!')
  employees = []
  loadQuickClock()
}

// ═══════════════════════════════════════════════════════════════════════════
// EMPLOYEES
// ═══════════════════════════════════════════════════════════════════════════
let allEmployees = []

async function loadEmployees() {
  const data = await apiFetch('/api/employees')
  allEmployees = data.data || []
  employees = allEmployees
  populateEmployeeSelects(allEmployees)
  renderEmployeesTable(allEmployees)
}

function renderEmployeesTable(list) {
  const container = document.getElementById('employees-table')
  if (!list.length) {
    container.innerHTML = '<div class="p-10 text-center text-slate-400 text-sm"><i class="fas fa-users-slash text-3xl mb-3 block"></i>No employees found</div>'
    return
  }
  container.innerHTML = \`
    <table class="w-full text-sm">
      <thead>
        <tr class="bg-slate-50 text-slate-500 text-xs uppercase tracking-wide">
          <th class="px-5 py-3 text-left font-semibold">Employee</th>
          <th class="px-5 py-3 text-left font-semibold">Department</th>
          <th class="px-5 py-3 text-left font-semibold">Position</th>
          <th class="px-5 py-3 text-left font-semibold">Status</th>
          <th class="px-5 py-3 text-left font-semibold">Actions</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-slate-50">
        \${list.map(e => \`
          <tr class="hover:bg-slate-50 transition-colors">
            <td class="px-5 py-3.5">
              <div class="flex items-center gap-3">
                <div class="w-9 h-9 rounded-full btn-primary flex items-center justify-center text-white font-bold text-sm shrink-0">\${e.name.charAt(0)}</div>
                <div>
                  <div class="font-medium text-slate-800">\${e.name}</div>
                  <div class="text-xs text-slate-400">\${e.email || '—'}</div>
                </div>
              </div>
            </td>
            <td class="px-5 py-3.5 text-slate-600">\${e.department || '—'}</td>
            <td class="px-5 py-3.5 text-slate-600">\${e.position || '—'}</td>
            <td class="px-5 py-3.5">\${statusBadge(e.is_clocked_in)}</td>
            <td class="px-5 py-3.5">
              <div class="flex items-center gap-2">
                <button onclick="editEmployee(\${e.id})"
                  class="text-xs text-indigo-500 hover:text-indigo-700 hover:bg-indigo-50 px-2.5 py-1.5 rounded-lg transition-colors font-medium">
                  <i class="fas fa-pen-to-square mr-1"></i>Edit
                </button>
                <button onclick="deleteEmployee(\${e.id}, '\${e.name}')"
                  class="text-xs text-red-400 hover:text-red-600 hover:bg-red-50 px-2.5 py-1.5 rounded-lg transition-colors font-medium">
                  <i class="fas fa-trash mr-1"></i>Remove
                </button>
              </div>
            </td>
          </tr>
        \`).join('')}
      </tbody>
    </table>\`
}

function filterEmployees() {
  const q = document.getElementById('employee-search').value.toLowerCase()
  renderEmployeesTable(allEmployees.filter(e =>
    e.name.toLowerCase().includes(q) ||
    (e.department || '').toLowerCase().includes(q) ||
    (e.email || '').toLowerCase().includes(q)
  ))
}

function showAddEmployeeModal() {
  document.getElementById('modal-employee-title').textContent = 'Add Employee'
  document.getElementById('emp-id').value = ''
  document.getElementById('emp-name').value = ''
  document.getElementById('emp-email').value = ''
  document.getElementById('emp-department').value = ''
  document.getElementById('emp-position').value = ''
  document.getElementById('emp-pin').value = ''
  document.getElementById('modal-employee').classList.remove('hidden')
}

async function editEmployee(id) {
  const data = await apiFetch('/api/employees/' + id)
  const e = data.data
  document.getElementById('modal-employee-title').textContent = 'Edit Employee'
  document.getElementById('emp-id').value = e.id
  document.getElementById('emp-name').value = e.name || ''
  document.getElementById('emp-email').value = e.email || ''
  document.getElementById('emp-department').value = e.department || ''
  document.getElementById('emp-position').value = e.position || ''
  document.getElementById('emp-pin').value = e.pin || ''
  document.getElementById('modal-employee').classList.remove('hidden')
}

async function saveEmployee(e) {
  e.preventDefault()
  const id = document.getElementById('emp-id').value
  const payload = {
    name: document.getElementById('emp-name').value,
    email: document.getElementById('emp-email').value,
    department: document.getElementById('emp-department').value,
    position: document.getElementById('emp-position').value,
    pin: document.getElementById('emp-pin').value
  }
  if (id) {
    await apiFetch('/api/employees/' + id, { method: 'PUT', data: payload })
    showToast('Employee updated!')
  } else {
    await apiFetch('/api/employees', { method: 'POST', data: payload })
    showToast('Employee added!')
  }
  closeModal('modal-employee')
  employees = []
  loadEmployees()
}

function deleteEmployee(id, name) {
  document.getElementById('confirm-msg').textContent = \`Remove \${name} from the system?\`
  confirmCallback = async () => {
    await apiFetch('/api/employees/' + id, { method: 'DELETE' })
    showToast('Employee removed')
    employees = []
    loadEmployees()
  }
  document.getElementById('confirm-btn').onclick = () => { confirmCallback(); closeModal('modal-confirm') }
  document.getElementById('modal-confirm').classList.remove('hidden')
}

// ═══════════════════════════════════════════════════════════════════════════
// TIME LOG
// ═══════════════════════════════════════════════════════════════════════════
async function loadTimelog() {
  const emps = await fetchEmployees()
  populateEmployeeSelects(emps)

  const empId = document.getElementById('log-employee-filter').value
  const from = document.getElementById('log-date-from').value
  const to = document.getElementById('log-date-to').value
  let url = \`/api/entries?page=\${currentPage}&limit=20\`
  if (empId) url += '&employee_id=' + empId
  if (from) url += '&date_from=' + from
  if (to) url += '&date_to=' + to

  const data = await apiFetch(url)
  const entries = data.data || []
  const pg = data.pagination || {}

  const container = document.getElementById('timelog-table')
  if (!entries.length) {
    container.innerHTML = '<div class="p-10 text-center text-slate-400 text-sm"><i class="fas fa-clock text-3xl mb-3 block"></i>No time entries found</div>'
  } else {
    container.innerHTML = \`
      <table class="w-full text-sm">
        <thead>
          <tr class="bg-slate-50 text-slate-500 text-xs uppercase tracking-wide">
            <th class="px-5 py-3 text-left font-semibold">Employee</th>
            <th class="px-5 py-3 text-left font-semibold">Clock In</th>
            <th class="px-5 py-3 text-left font-semibold">Clock Out</th>
            <th class="px-5 py-3 text-left font-semibold">Duration</th>
            <th class="px-5 py-3 text-left font-semibold">Type</th>
            <th class="px-5 py-3 text-left font-semibold">Notes</th>
            <th class="px-5 py-3 text-left font-semibold">Actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-50">
          \${entries.map(entry => \`
            <tr class="hover:bg-slate-50 transition-colors">
              <td class="px-5 py-3.5 font-medium text-slate-800">\${entry.employee_name}</td>
              <td class="px-5 py-3.5 text-slate-600 whitespace-nowrap">\${fmtDatetime(entry.clock_in)}</td>
              <td class="px-5 py-3.5 text-slate-600 whitespace-nowrap">\${fmtDatetime(entry.clock_out)}</td>
              <td class="px-5 py-3.5 font-semibold text-indigo-600">\${fmtDuration(entry.total_minutes)}</td>
              <td class="px-5 py-3.5">\${entryTypeBadge(entry.entry_type)}</td>
              <td class="px-5 py-3.5 text-slate-400 text-xs max-w-32 truncate">\${entry.notes || '—'}</td>
              <td class="px-5 py-3.5">
                <div class="flex items-center gap-2">
                  <button onclick="editEntry(\${entry.id})"
                    class="text-xs text-indigo-500 hover:text-indigo-700 hover:bg-indigo-50 px-2.5 py-1.5 rounded-lg transition-colors font-medium">
                    <i class="fas fa-pen-to-square"></i>
                  </button>
                  <button onclick="deleteEntry(\${entry.id})"
                    class="text-xs text-red-400 hover:text-red-600 hover:bg-red-50 px-2.5 py-1.5 rounded-lg transition-colors font-medium">
                    <i class="fas fa-trash"></i>
                  </button>
                </div>
              </td>
            </tr>
          \`).join('')}
        </tbody>
      </table>\`
  }

  const pgEl = document.getElementById('timelog-pagination')
  pgEl.innerHTML = \`
    <span>\${pg.total || 0} total entries</span>
    <div class="flex items-center gap-2">
      <button onclick="changePage(\${(pg.page || 1) - 1})" \${(pg.page || 1) <= 1 ? 'disabled' : ''}
        class="px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed text-xs">
        ← Prev
      </button>
      <span>Page \${pg.page || 1} of \${pg.pages || 1}</span>
      <button onclick="changePage(\${(pg.page || 1) + 1})" \${(pg.page || 1) >= (pg.pages || 1) ? 'disabled' : ''}
        class="px-3 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed text-xs">
        Next →
      </button>
    </div>
  \`
}

function changePage(p) { currentPage = p; loadTimelog() }

// ── Entry modal ─────────────────────────────────────────────────────────
function showAddEntryModal() {
  document.getElementById('modal-entry-title').textContent = 'Add Time Entry'
  document.getElementById('entry-id').value = ''
  document.getElementById('entry-employee').value = ''
  const now = dayjs().format('YYYY-MM-DDTHH:mm')
  document.getElementById('entry-clockin').value = now
  document.getElementById('entry-clockout').value = ''
  document.getElementById('entry-notes').value = ''
  fetchEmployees().then(emps => { populateEmployeeSelects(emps) })
  document.getElementById('modal-entry').classList.remove('hidden')
}

async function editEntry(id) {
  const data = await apiFetch('/api/entries/' + id)
  const entry = data.data
  document.getElementById('modal-entry-title').textContent = 'Edit Time Entry'
  document.getElementById('entry-id').value = entry.id
  document.getElementById('entry-employee').value = entry.employee_id
  document.getElementById('entry-clockin').value = dayjs(entry.clock_in).format('YYYY-MM-DDTHH:mm')
  document.getElementById('entry-clockout').value = entry.clock_out ? dayjs(entry.clock_out).format('YYYY-MM-DDTHH:mm') : ''
  document.getElementById('entry-notes').value = entry.notes || ''
  document.getElementById('modal-entry').classList.remove('hidden')
}

async function saveEntry(e) {
  e.preventDefault()
  const id = document.getElementById('entry-id').value
  const clockIn = document.getElementById('entry-clockin').value
  const clockOut = document.getElementById('entry-clockout').value
  const payload = {
    employee_id: parseInt(document.getElementById('entry-employee').value),
    clock_in: clockIn ? new Date(clockIn).toISOString() : null,
    clock_out: clockOut ? new Date(clockOut).toISOString() : null,
    notes: document.getElementById('entry-notes').value
  }
  if (id) {
    await apiFetch('/api/entries/' + id, { method: 'PUT', data: payload })
    showToast('Entry updated!')
  } else {
    await apiFetch('/api/entries', { method: 'POST', data: payload })
    showToast('Entry added!')
  }
  closeModal('modal-entry')
  loadTimelog()
}

function deleteEntry(id) {
  document.getElementById('confirm-msg').textContent = 'Delete this time entry? This cannot be undone.'
  document.getElementById('confirm-btn').onclick = async () => {
    await apiFetch('/api/entries/' + id, { method: 'DELETE' })
    showToast('Entry deleted')
    closeModal('modal-confirm')
    loadTimelog()
  }
  document.getElementById('modal-confirm').classList.remove('hidden')
}

// ═══════════════════════════════════════════════════════════════════════════
// REPORTS
// ═══════════════════════════════════════════════════════════════════════════
async function populateReportFilters() {
  const emps = await fetchEmployees()
  populateEmployeeSelects(emps)
}

async function loadReports() {
  const empId = document.getElementById('report-employee-filter').value
  const from = document.getElementById('report-date-from').value
  const to = document.getElementById('report-date-to').value

  let url = '/api/reports/summary?'
  if (empId) url += 'employee_id=' + empId + '&'
  if (from) url += 'date_from=' + from + '&'
  if (to) url += 'date_to=' + to + '&'

  const data = await apiFetch(url)
  const rows = data.data || []

  // Summary cards
  const totalHours = rows.reduce((s, r) => s + (r.total_hours || 0), 0)
  const totalShifts = rows.reduce((s, r) => s + (r.total_shifts || 0), 0)
  const avgHours = rows.length ? (totalHours / rows.length).toFixed(1) : 0
  const cards = document.getElementById('report-summary-cards')
  cards.innerHTML = [
    { icon: 'fa-users', color: 'indigo', val: rows.length, label: 'Employees' },
    { icon: 'fa-clock', color: 'blue', val: totalHours.toFixed(1) + 'h', label: 'Total Hours' },
    { icon: 'fa-calendar-check', color: 'green', val: totalShifts, label: 'Total Shifts' },
    { icon: 'fa-chart-bar', color: 'purple', val: avgHours + 'h', label: 'Avg Hours/Emp' }
  ].map(c => \`
    <div class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100">
      <div class="w-8 h-8 bg-\${c.color}-50 rounded-lg flex items-center justify-center mb-2">
        <i class="fas \${c.icon} text-\${c.color}-500 text-sm"></i>
      </div>
      <div class="text-2xl font-bold text-slate-800">\${c.val}</div>
      <div class="text-xs text-slate-400 mt-0.5">\${c.label}</div>
    </div>
  \`).join('')

  const container = document.getElementById('reports-table')
  if (!rows.length) {
    container.innerHTML = '<div class="p-10 text-center text-slate-400 text-sm"><i class="fas fa-chart-bar text-3xl mb-3 block"></i>No data for selected filters</div>'
    return
  }

  container.innerHTML = \`
    <table class="w-full text-sm">
      <thead>
        <tr class="bg-slate-50 text-slate-500 text-xs uppercase tracking-wide">
          <th class="px-5 py-3 text-left font-semibold">Employee</th>
          <th class="px-5 py-3 text-left font-semibold">Department</th>
          <th class="px-5 py-3 text-right font-semibold">Shifts</th>
          <th class="px-5 py-3 text-right font-semibold">Total Minutes</th>
          <th class="px-5 py-3 text-right font-semibold">Total Hours</th>
          <th class="px-5 py-3 text-left font-semibold">Period</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-slate-50">
        \${rows.map(r => {
          const pct = totalHours > 0 ? Math.round((r.total_hours / totalHours) * 100) : 0
          return \`<tr class="hover:bg-slate-50 transition-colors">
            <td class="px-5 py-4">
              <div class="flex items-center gap-3">
                <div class="w-8 h-8 rounded-full btn-primary flex items-center justify-center text-white font-bold text-xs">\${r.name.charAt(0)}</div>
                <div class="font-medium text-slate-800">\${r.name}</div>
              </div>
            </td>
            <td class="px-5 py-4 text-slate-500">\${r.department || '—'}</td>
            <td class="px-5 py-4 text-right font-semibold text-slate-700">\${r.total_shifts || 0}</td>
            <td class="px-5 py-4 text-right text-slate-500">\${r.total_minutes || 0}</td>
            <td class="px-5 py-4 text-right">
              <div class="font-bold text-indigo-600 text-base">\${r.total_hours || 0}h</div>
              <div class="w-24 ml-auto h-1.5 bg-slate-100 rounded-full mt-1">
                <div class="h-1.5 rounded-full bg-gradient-to-r from-indigo-400 to-purple-400" style="width:\${pct}%"></div>
              </div>
            </td>
            <td class="px-5 py-4 text-xs text-slate-400">
              \${r.first_entry ? fmtDate(r.first_entry) + ' – ' + fmtDate(r.last_entry) : '—'}
            </td>
          </tr>\`
        }).join('')}
      </tbody>
    </table>
  \`
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT
// ═══════════════════════════════════════════════════════════════════════════
async function populateExportFilters() {
  const emps = await fetchEmployees()
  populateEmployeeSelects(emps)
}

function getExportParams() {
  const emp = document.getElementById('export-employee').value
  const type = document.getElementById('export-type').value
  const from = document.getElementById('export-date-from').value
  const to = document.getElementById('export-date-to').value
  let params = 'type=' + type
  if (emp) params += '&employee_id=' + emp
  if (from) params += '&date_from=' + from
  if (to) params += '&date_to=' + to
  return params
}

function exportCSV() {
  const params = getExportParams()
  window.open('/api/export/csv?' + params, '_blank')
  showToast('CSV download started!', 'success')
}

function exportExcel() {
  // CSV with BOM for Excel
  const params = getExportParams()
  window.open('/api/export/csv?' + params, '_blank')
  showToast('Excel file (CSV) download started!', 'success')
}

async function exportPDF() {
  const emp = document.getElementById('export-employee').value
  const type = document.getElementById('export-type').value
  const from = document.getElementById('export-date-from').value
  const to = document.getElementById('export-date-to').value

  let url = type === 'summary' ? '/api/reports/summary?' : '/api/entries?limit=500&'
  if (emp) url += 'employee_id=' + emp + '&'
  if (from) url += 'date_from=' + from + '&'
  if (to) url += 'date_to=' + to + '&'

  const data = await apiFetch(url)
  const rows = data.data || []

  const now = dayjs().format('MMMM D, YYYY HH:mm')
  const fromLabel = from ? dayjs(from).format('MMM D, YYYY') : 'All time'
  const toLabel = to ? dayjs(to).format('MMM D, YYYY') : 'Now'

  let tableHTML = ''
  if (type === 'summary') {
    tableHTML = \`
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead>
          <tr style="background:#6366f1;color:white">
            <th style="padding:8px 12px;text-align:left">Employee</th>
            <th style="padding:8px 12px;text-align:left">Department</th>
            <th style="padding:8px 12px;text-align:right">Shifts</th>
            <th style="padding:8px 12px;text-align:right">Total Hours</th>
          </tr>
        </thead>
        <tbody>
          \${rows.map((r, i) => \`
            <tr style="background:\${i%2===0?'#f8fafc':'white'};border-bottom:1px solid #e2e8f0">
              <td style="padding:8px 12px;font-weight:500">\${r.name}</td>
              <td style="padding:8px 12px;color:#64748b">\${r.department || '—'}</td>
              <td style="padding:8px 12px;text-align:right">\${r.total_shifts || 0}</td>
              <td style="padding:8px 12px;text-align:right;font-weight:700;color:#6366f1">\${r.total_hours || 0}h</td>
            </tr>
          \`).join('')}
          <tr style="background:#f1f5f9;font-weight:700;border-top:2px solid #6366f1">
            <td colspan="2" style="padding:8px 12px">TOTAL</td>
            <td style="padding:8px 12px;text-align:right">\${rows.reduce((s,r)=>s+(r.total_shifts||0),0)}</td>
            <td style="padding:8px 12px;text-align:right;color:#6366f1">\${rows.reduce((s,r)=>s+(r.total_hours||0),0).toFixed(2)}h</td>
          </tr>
        </tbody>
      </table>\`
  } else {
    tableHTML = \`
      <table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead>
          <tr style="background:#6366f1;color:white">
            <th style="padding:7px 10px;text-align:left">Employee</th>
            <th style="padding:7px 10px;text-align:left">Clock In</th>
            <th style="padding:7px 10px;text-align:left">Clock Out</th>
            <th style="padding:7px 10px;text-align:right">Duration</th>
            <th style="padding:7px 10px;text-align:left">Type</th>
          </tr>
        </thead>
        <tbody>
          \${rows.map((r, i) => \`
            <tr style="background:\${i%2===0?'#f8fafc':'white'};border-bottom:1px solid #e2e8f0">
              <td style="padding:7px 10px;font-weight:500">\${r.employee_name}</td>
              <td style="padding:7px 10px;color:#475569">\${fmtDatetime(r.clock_in)}</td>
              <td style="padding:7px 10px;color:#475569">\${fmtDatetime(r.clock_out)}</td>
              <td style="padding:7px 10px;text-align:right;font-weight:600;color:#6366f1">\${fmtDuration(r.total_minutes)}</td>
              <td style="padding:7px 10px;color:#64748b">\${r.entry_type}</td>
            </tr>
          \`).join('')}
        </tbody>
      </table>\`
  }

  const printContent = \`
    <div style="font-family:Inter,Arial,sans-serif;max-width:900px;margin:0 auto;padding:20px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;padding-bottom:12px;border-bottom:2px solid #6366f1">
        <div>
          <h1 style="font-size:22px;font-weight:800;color:#1e293b;margin:0">TimeTrack Pro</h1>
          <p style="font-size:13px;color:#64748b;margin:4px 0 0">\${type === 'summary' ? 'Hours Summary Report' : 'Detailed Time Entries'}</p>
        </div>
        <div style="text-align:right;font-size:12px;color:#64748b">
          <div>Generated: \${now}</div>
          <div>Period: \${fromLabel} – \${toLabel}</div>
        </div>
      </div>
      \${tableHTML}
    </div>\`

  document.getElementById('print-content').innerHTML = printContent
  document.getElementById('print-area').classList.remove('hidden')
  showToast('PDF preview ready — click Print!', 'info')
  setTimeout(() => window.print(), 300)
}

// ── Modals ─────────────────────────────────────────────────────────────
function closeModal(id) {
  document.getElementById(id).classList.add('hidden')
}

// Close modals on backdrop click
document.querySelectorAll('[id^="modal-"]').forEach(modal => {
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal(modal.id)
  })
})

// ── Init ────────────────────────────────────────────────────────────────
async function init() {
  try {
    await fetchEmployees()
    populateEmployeeSelects(employees)
    loadDashboard()
  } catch(e) {
    console.error('Init error:', e)
  }
}
init()
</script>
</body>
</html>`)
})

export default app
