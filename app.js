// ===== Iron Strength - app.js =====
// Experience level is derived from 1RM / bodyweight / age — no training years.

// ---------- IndexedDB ----------
const DB_NAME = 'IronPeriodDB';
const DB_VERSION = 1;
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('workouts')) {
        const store = d.createObjectStore('workouts', { keyPath: 'id', autoIncrement: true });
        store.createIndex('date', 'date');
        store.createIndex('userId', 'userId');
      }
    };
    req.onsuccess = (e) => { db = e.target.result; resolve(db); };
    req.onerror = (e) => reject(e);
  });
}

function tx(storeName, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const store = t.objectStore(storeName);
    const result = fn(store);
    t.oncomplete = () => resolve(result);
    t.onerror = (e) => reject(e);
  });
}

function getAllWorkouts() {
  return new Promise((resolve) => {
    const t = db.transaction('workouts', 'readonly');
    const req = t.objectStore('workouts').getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => resolve([]);
  });
}

// ---------- State ----------
let programsData = null;
let currentProgram = null;
let currentWeek = 1;
let currentPhaseIdx = 0;
let currentDay = null;
let sessionLogs = {};

// ---------- Experience calculation (1RM + bodyweight + age) ----------
function getAgeFactor(age) {
  if (!age) return 1.0;
  if (age <= 30) return 1.0;
  if (age >= 60) return 0.75;
  return Math.max(0.75, 1.0 - (age - 30) * 0.005);
}

// Bodyweight-relative strength standards: [beginner, intermediate, advanced]
const STANDARDS = {
  male:   { squat: [0.85, 1.25, 1.75], bench: [0.65, 0.95, 1.30], deadlift: [1.00, 1.55, 2.15] },
  female: { squat: [0.65, 0.95, 1.35], bench: [0.45, 0.70, 1.00], deadlift: [0.80, 1.20, 1.70] },
  other:  { squat: [0.75, 1.10, 1.55], bench: [0.55, 0.82, 1.15], deadlift: [0.90, 1.38, 1.92] }
};

function calcExperienceLevel(profile) {
  const manual = (document.getElementById('user-experience') || {}).value;
  const stored = (profile && profile.experience) ? profile.experience : null;
  // If user manually picked a level, use it.
  if (stored) return stored;

  const std = STANDARDS[profile.gender] || STANDARDS.other;
  const bw = profile.weight || 1;
  const ageF = getAgeFactor(profile.age);
  const lifts = (profile.oneRM) || {};
  let total = 0, n = 0;
  for (const key of ['squat', 'bench', 'deadlift']) {
    const rm = parseFloat(lifts[key]) || 0;
    if (rm > 0) {
      const ratio = rm / bw;
      // Score against the intermediate threshold (scaled down slightly with age)
      total += Math.min(1.5, ratio / (std[key][1] * ageF));
      n++;
    }
  }
  if (n === 0) return 'beginner';
  const score = total / n;
  if (score >= 0.95) return 'advanced';
  if (score <= 0.6) return 'beginner';
  return 'intermediate';
}

// Estimated 1RMs for lifts the user didn't provide (from bodyweight, gender, age)
const BW_RATIOS = {
  male:   { squat: 0.90, bench: 0.65, deadlift: 1.15, ohp: 0.50, row: 0.75, pullup: 0.55 },
  female: { squat: 0.75, bench: 0.50, deadlift: 0.95, ohp: 0.40, row: 0.65, pullup: 0.40 },
  other:  { squat: 0.82, bench: 0.58, deadlift: 1.05, ohp: 0.45, row: 0.70, pullup: 0.48 }
};

function getEstimatedMaxes(profile) {
  const ratios = BW_RATIOS[profile.gender] || BW_RATIOS.other;
  const ageF = getAgeFactor(profile.age);
  const oneRM = profile.oneRM || {};
  const maxes = {};
  for (const key of Object.keys(ratios)) {
    const known = parseFloat(oneRM[key]) || 0;
    maxes[key] = known > 0 ? known : Math.round(profile.weight * ratios[key] * ageF);
  }
  return maxes;
}

function calc1RM(weight, reps) {
  if (!weight || reps <= 0) return weight || 0;
  if (reps === 1) return weight;
  return Math.round(weight * (1 + reps / 30)); // Epley
}

// ---------- 1RM helpers ----------
function oneRMFor(exerciseId) {
  // Try known 1RM from profile, then estimated, then history.
  const p = profile || {};
  const map = { squat: 'squat', back_squat: 'squat', front_squat: 'squat',
                bench: 'bench', bench_press: 'bench', incline_bench: 'bench',
                deadlift: 'deadlift', ohp: 'ohp', overhead_press: 'ohp',
                barbell_row: 'row', row: 'row', pullup: 'pullup', pull_up: 'pullup' };
  const key = map[exerciseId] || null;
  if (key) {
    const known = parseFloat((p.oneRM || {})[key]) || 0;
    if (known > 0) return known;
    const est = (p.estimatedMaxes || {})[key];
    if (est > 0) return est;
  }
  return 0;
}

// Warm-up sets: 40 / 55 / 70 / 85% of 1RM when known, else % of working weight.
function genWarmupSets(targetWeight, targetReps, exerciseId) {
  const rm = oneRMFor(exerciseId);
  if (rm > 0) {
    const pcts = [0.40, 0.55, 0.70, 0.85];
    return pcts.map(p => roundWeight(rm * p)).filter(w => w < targetWeight);
  }
  if (!targetWeight || targetWeight <= 0) return [];
  // Fallback: relative to working weight
  const percents = [0.5, 0.65, 0.8];
  return percents.map(p => roundWeight(targetWeight * p));
}

function roundWeight(w) {
  if (w <= 0) return 0;
  if (w < 50) return Math.round(w / 2.5) * 2.5;
  return Math.round(w / 5) * 5;
}

// ---------- Program resolution ----------
function findProgram() {
  if (!programsData) return null;
  let list = programsData.programs || programsData;
  // Handle a single program object (not an array)
  if (!Array.isArray(list)) {
    if (list.days) return list;
    list = Object.values(list);
  }
  if (!profile) return list[0] || null;
  let best = null;
  let bestScore = -1;
  for (const prog of list) {
    let score = 0;
    if (prog.experience === profile.experience) score += 10;
    if (prog.goal === profile.goal) score += 5;
    if (score > bestScore) { bestScore = score; best = prog; }
  }
  return best || list[0] || null;
}

function getDayNames() {
  if (!currentProgram) return [];
  const days = currentProgram.days || {};
  return Object.keys(days).sort();
}

function getWorkoutForDay(dayKey) {
  if (!currentProgram) return null;
  const day = currentProgram.days[dayKey];
  if (!day) return null;
  // Determine week/phase
  const phaseIdx = Math.min(Math.floor((currentWeek - 1) / 4), (currentProgram.phases?.length || 1) - 1);
  const phase = currentProgram.phases ? currentProgram.phases[phaseIdx] : { name: 'Week ' + currentWeek };
  const intensityPct = phase.intensity_pct ? phase.intensity_pct[phaseIdx % phase.intensity_pct.length] : 80;
  return { day, phase, phaseIdx, intensityPct };
}

// ---------- Workout rendering ----------
function renderWorkoutGrid() {
  const grid = document.getElementById('workout-grid');
  if (!grid) return;
  const days = getDayNames();
  const doneDates = new Set(workoutHistory.map(w => w.date));
  grid.innerHTML = days.map(dayKey => {
    const day = currentProgram.days[dayKey];
    const done = doneDates.has(todayISO());
    const label = dayKey.replace('day', 'Day ');
    return `<button class="workout-day-card ${done ? 'completed' : ''}" data-day="${dayKey}">
      <div class="card-emoji">${dayEmoji(dayKey)}</div>
      <div class="card-name">${day.name || label}</div>
      <div class="card-focus">${day.focus || ''}</div>
      <div class="card-exercises">${(day.main_exercises?.length || 0) + (day.accessory_exercises?.length || 0)} exercises</div>
      ${done ? '<div class="card-badge completed">✓ Done today</div>' : ''}
    </button>`;
  }).join('');
}

function dayEmoji(dayKey) {
  const map = { day1: '🔥', day2: '💪', day3: '🦵', day4: '🏆' };
  return map[dayKey] || '🏋️';
}

function renderWorkoutScreen(dayKey) {
  const info = getWorkoutForDay(dayKey);
  if (!info) return;
  const { day, phase, phaseIdx } = info;
  currentDay = dayKey;
  sessionLogs = {};

  document.getElementById('workout-title').textContent = day.name || dayKey;
  document.getElementById('workout-subtitle').textContent =
    `Week ${currentWeek} · ${phase.name || 'Phase ' + (phaseIdx + 1)} · Day ${dayKey.replace('day', '')}`;

  const container = document.getElementById('exercise-list') || document.getElementById('workout-exercises');
  container.innerHTML = '';

  const mainList = day.main_exercises || [];
  const accList = day.accessory_exercises || [];

  container.innerHTML = renderExerciseBlock('Main Lifts', mainList, true);
  if (accList.length) container.innerHTML += renderExerciseBlock('Accessories', accList, false);
}

function renderExerciseBlock(title, exercises, isMain) {
  if (!exercises || !exercises.length) return '';
  const rows = exercises.map(ex => {
    const warmups = isMain ? genWarmupSets(0, 0, ex.id) : [];
    const rm = oneRMFor(ex.id);
    const targetInfo = rm > 0 ? `${rm} lb 1RM` : `${ex.reps} reps × ${ex.sets} sets`;
    return `<div class="exercise-card" data-ex="${ex.id}">
      <div class="exercise-card-header">
        <div class="exercise-card-name">${ex.name}</div>
        <div class="exercise-card-target">${targetInfo}</div>
      </div>
      ${warmups.length ? `<div class="warmup-row"><span class="warmup-label">Warm-up:</span> ${warmups.map(w => `<span class="warmup-chip">${w} lb</span>`).join('')}</div>` : ''}
      <div class="exercise-set-row">
        <span>${ex.sets} × ${ex.reps}</span>
        <button class="btn btn-secondary btn-sm" onclick="openExercise('${ex.id}')">Log</button>
      </div>
    </div>`;
  }).join('');
  return `<div class="section-title">${title}</div>${rows}`;
}

// ---------- Exercise detail / logging ----------
function openExercise(exerciseId) {
  const info = getWorkoutForDay(currentDay);
  if (!info) return;
  const all = [...(info.day.main_exercises || []), ...(info.day.accessory_exercises || [])];
  const ex = all.find(e => e.id === exerciseId);
  if (!ex) return;
  const rm = oneRMFor(exerciseId);
  const detail = document.getElementById('exercise-detail');
  document.getElementById('exercise-title').textContent = ex.name;
  document.getElementById('exercise-subtitle').textContent = `${ex.sets} sets × ${ex.reps} reps`;
  const warmups = genWarmupSets(0, 0, exerciseId);
  detail.innerHTML = `
    ${warmups.length ? `<div class="section-title">Warm-up (from your 1RM)</div>
    <div class="warmup-row">${warmups.map(w => `<span class="warmup-chip">${w} lb</span>`).join('')}</div>` : ''}
    <div class="section-title">Working sets</div>
    <div id="working-sets"></div>
    <button class="btn btn-primary" id="btn-log-set-done" style="margin-top:12px">Log Set</button>`;
  const ws = document.getElementById('working-sets');
  ws.innerHTML = Array.from({length: ex.sets}, (_, i) => `
    <div class="set-row">
      <span class="set-num">Set ${i + 1}</span>
      <input type="number" class="set-weight" data-set="${i}" placeholder="Weight" step="5">
      <span class="set-x">×</span>
      <input type="number" class="set-reps" data-set="${i}" placeholder="Reps" value="${ex.reps}">
    </div>`).join('');
  document.getElementById('btn-log-set-done').onclick = () => logSet(ex, rm);
  showScreen('exercise-screen');
}

function logSet(ex, rm) {
  const weights = [...document.querySelectorAll('.set-weight')].map(i => parseFloat(i.value) || 0);
  const reps = [...document.querySelectorAll('.set-reps')].map(i => parseInt(i.value) || 0);
  const logged = { exercise: ex.id, name: ex.name, weights, reps, date: todayISO() };
  saveWorkout(logged);
  toast(`Logged ${ex.name}`);
}

function saveWorkout(log) {
  if (!db) return;
  const t = db.transaction('workouts', 'readwrite');
  t.objectStore('workouts').add({ ...log, ts: Date.now() });
  t.oncomplete = () => { toast('Saved to history'); };
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// ---------- Screens ----------
let workoutHistory = [];
let profile = null;

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- Init ----------
async function init() {
  await openDB();
  const saved = localStorage.getItem('ironperiod_profile');
  if (saved) {
    profile = JSON.parse(saved);
    profile.experience = calcExperienceLevel(profile);
    profile.estimatedMaxes = getEstimatedMaxes(profile);
    workoutHistory = await getAllWorkouts();
    await loadPrograms();
    showScreen('dashboard-screen');
    renderDashboard();
  } else {
    showScreen('setup-screen');
  }
}

async function loadPrograms() {
  try {
    const res = await fetch('data/programs.json');
    programsData = await res.json();
    currentProgram = findProgram();
  } catch (e) {
    console.error('Failed to load programs', e);
  }
}

function renderDashboard() {
  document.getElementById('top-name').textContent = profile ? profile.name : '';
  document.getElementById('stat-experience').textContent = profile ? profile.experience : '—';
  document.getElementById('stat-sessions').textContent = workoutHistory.length;
  document.getElementById('stat-week').textContent = currentWeek;
  renderWorkoutGrid();
}

// ---------- Event wiring ----------
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('profile-form');
  if (form) form.addEventListener('submit', (e) => {
    e.preventDefault();
    profile = {
      name: document.getElementById('user-name').value,
      weight: parseFloat(document.getElementById('user-weight').value),
      age: parseInt(document.getElementById('user-age').value),
      gender: document.getElementById('user-gender').value,
      experience: document.getElementById('user-experience').value || '',
      goal: document.getElementById('user-goal').value,
      equipment: document.getElementById('user-equipment').value,
      oneRM: {
        squat: parseFloat(document.getElementById('rm-squat').value) || 0,
        bench: parseFloat(document.getElementById('rm-bench').value) || 0,
        deadlift: parseFloat(document.getElementById('rm-deadlift').value) || 0,
        ohp: parseFloat(document.getElementById('rm-ohp').value) || 0
      }
    };
    profile.experience = calcExperienceLevel(profile);
    profile.estimatedMaxes = getEstimatedMaxes(profile);
    localStorage.setItem('ironperiod_profile', JSON.stringify(profile));
    loadPrograms().then(() => {
      showScreen('dashboard-screen');
      renderDashboard();
    });
  });

  // Day card clicks
  document.getElementById('workout-grid')?.addEventListener('click', (e) => {
    const card = e.target.closest('.workout-day-card');
    if (!card) return;
    renderWorkoutScreen(card.dataset.day);
    showScreen('workout-screen');
  });

  // Back buttons
  const backToDash = () => { showScreen('dashboard-screen'); renderDashboard(); };
  ['btn-back-dash', 'btn-back-dash2', 'btn-back-dash3', 'btn-back-dash4', 'btn-back-dash5']
    .forEach(id => document.getElementById(id)?.addEventListener('click', backToDash));
  document.getElementById('btn-back-workout')?.addEventListener('click', () => showScreen('workout-screen'));
  document.getElementById('btn-settings')?.addEventListener('click', () => showScreen('profile-screen'));
  document.getElementById('btn-complete-workout')?.addEventListener('click', () => {
    currentWeek++;
    toast('Workout complete!');
    backToDash();
  });
});

init().catch(err => console.error('Init failed:', err));

// Register service worker (required for PWA install + offline)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(err => console.error('SW registration failed:', err));
  });
}

// PWA install prompt: show the ⬇️ button only when installable & not installed
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  const btn = document.getElementById('btn-install');
  if (btn && !window.matchMedia('(display-mode: standalone)').matches) btn.style.display = '';
});
window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  const btn = document.getElementById('btn-install');
  if (btn) btn.style.display = 'none';
  toast('Iron Strength installed');
});
document.getElementById('btn-install')?.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  document.getElementById('btn-install').style.display = 'none';
});
