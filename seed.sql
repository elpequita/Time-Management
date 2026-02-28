-- Seed data: sample employees
INSERT OR IGNORE INTO employees (id, name, email, department, position, pin) VALUES
  (1, 'Alice Johnson', 'alice@company.com', 'Engineering', 'Software Engineer', '1234'),
  (2, 'Bob Smith', 'bob@company.com', 'Marketing', 'Marketing Manager', '2345'),
  (3, 'Carol White', 'carol@company.com', 'HR', 'HR Specialist', '3456'),
  (4, 'David Brown', 'david@company.com', 'Engineering', 'DevOps Engineer', '4567'),
  (5, 'Eva Martinez', 'eva@company.com', 'Sales', 'Sales Representative', '5678');

-- Sample time entries for Alice
INSERT OR IGNORE INTO time_entries (employee_id, clock_in, clock_out, total_minutes, entry_type, notes) VALUES
  (1, datetime('now', '-7 days', '+9 hours'), datetime('now', '-7 days', '+17 hours'), 480, 'clock', NULL),
  (1, datetime('now', '-6 days', '+8 hours', '30 minutes'), datetime('now', '-6 days', '+17 hours', '30 minutes'), 540, 'clock', NULL),
  (1, datetime('now', '-5 days', '+9 hours'), datetime('now', '-5 days', '+16 hours'), 420, 'clock', NULL),
  (1, datetime('now', '-4 days', '+9 hours'), datetime('now', '-4 days', '+17 hours'), 480, 'manual', 'Adjusted for offsite meeting'),
  (1, datetime('now', '-3 days', '+8 hours'), datetime('now', '-3 days', '+16 hours'), 480, 'clock', NULL);

-- Sample time entries for Bob
INSERT OR IGNORE INTO time_entries (employee_id, clock_in, clock_out, total_minutes, entry_type, notes) VALUES
  (2, datetime('now', '-7 days', '+9 hours'), datetime('now', '-7 days', '+18 hours'), 540, 'clock', NULL),
  (2, datetime('now', '-6 days', '+9 hours'), datetime('now', '-6 days', '+17 hours'), 480, 'clock', NULL),
  (2, datetime('now', '-5 days', '+10 hours'), datetime('now', '-5 days', '+18 hours'), 480, 'clock', NULL),
  (2, datetime('now', '-3 days', '+9 hours'), datetime('now', '-3 days', '+17 hours'), 480, 'clock', NULL);

-- Sample time entries for Carol
INSERT OR IGNORE INTO time_entries (employee_id, clock_in, clock_out, total_minutes, entry_type, notes) VALUES
  (3, datetime('now', '-7 days', '+8 hours'), datetime('now', '-7 days', '+16 hours'), 480, 'clock', NULL),
  (3, datetime('now', '-6 days', '+8 hours'), datetime('now', '-6 days', '+16 hours'), 480, 'clock', NULL),
  (3, datetime('now', '-4 days', '+8 hours'), datetime('now', '-4 days', '+16 hours'), 480, 'manual', 'Work from home day'),
  (3, datetime('now', '-3 days', '+8 hours'), datetime('now', '-3 days', '+16 hours'), 480, 'clock', NULL);
