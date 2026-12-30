/* =========================================================
   Iron Period — app.js
   Experience is derived from 1RM / bodyweight / age.
   Workouts can be done in any order, on any day.
   ========================================================= */
'use strict';

// ---------- IndexedDB ----------
const DB_NAME = 'IronPeriodDB';
const DB_VERSION = 1;
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('profile')) d.createObjectStore('profile', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('workouts')) d.createObjectStore('workouts', { keyPath: 'id', autoIncrement: true });
      if (!d.objectStoreNames.contains('maxes')) d.createObjectStore('maxes', { keyPath: 'id' });
    };
    req.onsuccess = (e) => { db = e.target.result; resolve(db); };
    req.onerror = (e) => reject(e.target.error);
  });
}

function dbPut(store, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = resolve;
    tx.onerror = (e) => reject(e.target.error);
  });
}

function dbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = (e) => reject(e.target.error);
  });
}

function dbDelete(store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = resolve;
    tx.onerror = (e) => reject(e.target.error);
  });
}

// ---------- State ----------
let profile = null;          // { id:'me', name, gender, age, bodyweight, units, goal, equipment }
let maxes = {};              // { squat: 315, bench: 225, deadlift: 405, ohp: 135 }
let programsData = null;     // loaded from data/programs.json
let activeProgram = null;    // chosen program object
let currentWeek = 1;
let currentDay = null;       // 'day1'..'day4'
let exerciseMeta = {};        // id -> {name, muscle}

// ---------- Strength standards ----------
// ratio = 1RM / bodyweight, [beginner, intermediate, advanced]
const STANDARDS = {
  male:   { squat: [0.85, 1.25, 1.75], bench: [0.65, 0.95, 1.30], deadlift: [1.00, 1.55, 2.15], ohp: [0.45, 0.65, 0.90] },
  female: { squat: [0.65, 0.95, 1.35], bench: [0.45, 0.70, 1.00], deadlift: [0.80, 1.20, 1.70], ohp: [0.30, 0.45, 0.65] }
};

function ageFactor(age) {
  if (age <= 30) return 1.0;
  if (age >= 60) return 0.75;
  return Math.max(0.75, 1.0 - (age - 30) * 0.005);
}

// Experience level from known 1RMs / bodyweight / age.
// Falls back to bodyweight-only estimate when a lift is unknown.
function calcExperienceLevel() {
  const std = STANDARDS[profile.gender] || STANDARDS.male;
  const af = ageFactor(profile.age || 30);
  const bw = profile.bodyweight || 180;
  let sum = 0, n = 0;
  for (const lift of ['squat', 'bench', 'deadlift']) {
    const known = maxes[lift];
    let oneRM;
    if (known && known > 0) {
      oneRM = known;
    } else {
      // estimate from bodyweight (conservative beginner-ish default)
      oneRM = bw * (std[lift][0] + std[lift][1]) / 2 * af;
    }
    const ratio = oneRM / bw;
    // score against intermediate threshold scaled by age
    const score = ratio / (std[lift][1] * af);
    sum += score;
    n++;
  }
  const avg = sum / n;
  if (avg >= 1.15) return 'advanced';
  if (avg >= 0.80) return 'intermediate';
  return 'beginner';
}

// Estimated maxes for lifts with no known 1RM
function estimatedMax(lift) {
  const std = STANDARDS[profile.gender] || STANDARDS.male;
  const af = ageFactor(profile.age || 30);
  return (profile.bodyweight || 180) * std[lift][0] * af;
}

function effectiveMax(lift) {
  const m = maxes[lift];
  if (m && m > 0) return m;
  return estimatedMax(lift);
}

// ---------- Epley 1RM ----------
function calc1RM(weight, reps) {
  if (!weight || weight <= 0) return 0;
  if (!reps || reps <= 0) return weight;
  if (reps > 30) return weight;
  return Math.round(weight * (1 + reps / 30));
}

// ---------- Weight helpers ----------
function toDisplay(weight) {
  if (profile.units === 'kg') return Math.round(weight * 0.453592 * 10) / 10;
  return Math.round(weight);
}

function roundWeight(w) {
  // round to nearest 5 lb (or 2.5 kg)
  if (profile.units === 'kg') return Math.round(w / 2.5) * 2.5;
  return Math.round(w / 5) * 5;
}

// Working weight for a main lift given week intensity %
function workingWeight(lift, pct) {
  return roundWeight(effectiveMax(lift) * pct);
}

// ---------- Warm-up sets ----------
// When a true 1RM is known: 40/55/70/85% of 1RM.
// Otherwise: % of working weight.
function genWarmupSets(targetWeight, exerciseId) {
  const mains = ['squat', 'deadlift', 'bench', 'overhead_press'];
  const key = exerciseId.replace(/_.*$/, '');
  const known = maxes[key] && maxes[key] > 0;
  if (known && mains.includes(key)) {
    const rm = maxes[key];
    return [0.40, 0.55, 0.70, 0.85].map(p => ({ weight: roundWeight(rm * p), reps: 5 }));
  }
  // fallback: percentages of working weight
  return [0.50, 0.65, 0.80].map(p => ({ weight: roundWeight(targetWeight * p), reps: 5 }));
}

// ---------- Program loading ----------
async function loadPrograms() {
  const res = await fetch('data/programs.json');
  programsData = await res.json();
}

function findProgram() {
  const level = calcExperienceLevel();
  const eq = profile.equipment;
  const goal = profile.goal;
  // programsData shape: array of programs
  const list = Array.isArray(programsData) ? programsData : programsData.programs;
  if (!list) return null;
  return list.find(p => p.experience === level && p.equipment === eq && p.goal === goal) || list[0];
}

// ---------- Screens ----------
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById('screen-' + id);
  if (el) el.classList.add('active');
  window.scrollTo(0, 0);
}

// ---------- Profile form ----------
function readProfileForm() {
  profile = {
    id: 'me',
    name: document.getElementById('user-name').value.trim() || 'Lifter',
    gender: document.getElementById('user-gender').value,
    age: parseInt(document.getElementById('user-age').value, 10) || 30,
    bodyweight: parseFloat(document.getElementById('user-bodyweight').value) || 180,
    units: document.getElementById('user-units').value,
    goal: document.getElementById('user-goal').value,
    equipment: document.getElementById('user-equipment').value
  };
  maxes = {};
  const sq = parseFloat(document.getElementById('rm-squat').value);
  const bn = parseFloat(document.getElementById('rm-bench').value);
  const dl = parseFloat(document.getElementById('rm-deadlift').value);
  const oh = parseFloat(document.getElementById('rm-ohp').value);
  if (sq > 0) maxes.squat = sq;
  if (bn > 0) maxes.bench = bn;
  if (dl > 0) maxes.deadlift = dl;
  if (oh > 0) maxes.ohp = oh;
}

function fillProfileForm() {
  if (!profile) return;
  document.getElementById('user-name').value = profile.name || '';
  document.getElementById('user-gender').value = profile.gender || 'male';
  document.getElementById('user-age').value = profile.age || 30;
  document.getElementById('user-bodyweight').value = profile.bodyweight || 180;
  document.getElementById('user-units').value = profile.units || 'lb';
  document.getElementById('user-goal').value = profile.goal || 'strength';
  document.getElementById('user-equipment').value = profile.equipment || 'full_gym';
  document.getElementById('rm-squat').value = maxes.squat || '';
  document.getElementById('rm-bench').value = maxes.bench || '';
  document.getElementById('rm-deadlift').value = maxes.deadlift || '';
  document.getElementById('rm-ohp').value = maxes.ohp || '';
}

// live preview of experience level as user types
function updateLevelPreview() {
  const box = document.getElementById('level-preview');
  const tmp = {
    gender: document.getElementById('user-gender').value,
    age: parseInt(document.getElementById('user-age').value, 10) || 30,
    bodyweight: parseFloat(document.getElementById('user-bodyweight').value) || 180
  };
  const tmpMaxes = {};
  const sq = parseFloat(document.getElementById('rm-squat').value);
  const bn = parseFloat(document.getElementById('rm-bench').value);
  const dl = parseFloat(document.getElementById('rm-deadlift').value);
  if (sq > 0) tmpMaxes.squat = sq;
  if (bn > 0) tmpMaxes.bench = bn;
  if (dl > 0) tmpMaxes.deadlift = dl;

  const std = STANDARDS[tmp.gender] || STANDARDS.male;
  const af = ageFactor(tmp.age);
  const bw = tmp.bodyweight;
  let sum = 0, n = 0;
  for (const lift of ['squat', 'bench', 'deadlift']) {
    const oneRM = tmpMaxes[lift] && tmpMaxes[lift] > 0 ? tmpMaxes[lift] : bw * (std[lift][0] + std[lift][1]) / 2 * af;
    sum += (oneRM / bw) / (std[lift][1] * af);
    n++;
  }
  const avg = sum / n;
  const level = avg >= 1.15 ? 'Advanced' : avg >= 0.80 ? 'Intermediate' : 'Beginner';
  box.style.display = 'block';
  box.innerHTML = `Based on your 1RMs, bodyweight and age: <strong>${level}</strong>`;
}

// ---------- Dashboard ----------
function renderDashboard() {
  activeProgram = findProgram();
  const level = calcExperienceLevel();
  document.getElementById('dash-title').textContent = `Week ${currentWeek} of ${activeProgram ? (activeProgram.weeks || 12) : 12}`;
  document.getElementById('dash-subtitle').textContent =
    `${profile.name} · ${level.charAt(0).toUpperCase() + level.slice(1)} · ${profile.bodyweight} ${profile.units === 'kg' ? 'kg' : 'lb'} BW`;

  const phases = activeProgram ? activeProgram.phases : [];
  const phase = phases.find(ph => currentWeek >= ph.weeks[0] && currentWeek <= ph.weeks[1]) || phases[0];
  document.getElementById('week-title').textContent = `Week ${currentWeek}`;
  document.getElementById('phase-name').textContent = phase ? phase.name : '';
  const pct = phase && phase.intensity_pct ? phase.intensity_pct[currentWeek % phase.intensity_pct.length] : 80;
  document.getElementById('week-intensity-hint').textContent = phase ? `Phase intensity: ~${pct}% of 1RM` : '';

  renderWorkoutGrid();
}

function renderWorkoutGrid() {
  const grid = document.getElementById('workout-grid');
  grid.innerHTML = '';
  if (!activeProgram || !activeProgram.days) return;
  const done = completedDaysThisWeek();

  for (const key of Object.keys(activeProgram.days)) {
    const day = activeProgram.days[key];
    const card = document.createElement('div');
    card.className = 'workout-day-card' + (done.includes(key) ? ' completed' : '');
    const exCount = (day.main_exercises || []).length + (day.accessory_exercises || []).length;
    card.innerHTML = `
      <div class="card-emoji">${day.emoji || '🏋️'}</div>
      <div class="card-name">${day.name}</div>
      <div class="card-focus">${day.focus || ''}</div>
      <div class="card-exercises">${exCount} exercises</div>
      <div class="card-badge">${done.includes(key) ? '✓ Done' : 'Tap to start'}</div>
    `;
    card.addEventListener('click', () => startWorkout(key));
    grid.appendChild(card);
  }
}

function completedDaysThisWeek() {
  // stored in localStorage as { '2026-W01': ['day1','day3'] }
  try {
    const wk = weekKey();
    const data = JSON.parse(localStorage.getItem('ironperiod_weeks') || '{}');
    return data[wk] || [];
  } catch { return []; }
}

function weekKey() {
  // ISO week number of today
  const d = new Date();
  const start = new Date(d.getFullYear(), 0, 1);
  const days = Math.floor((d - start) / 86400000);
  const wk = Math.floor((days + start.getDay() + 1) / 7);
  return `${d.getFullYear()}-W${String(wk).padStart(2, '0')}`;
}

function markDayDone(dayKey) {
  try {
    const wk = weekKey();
    const data = JSON.parse(localStorage.getItem('ironperiod_weeks') || '{}');
    if (!data[wk]) data[wk] = [];
    if (!data[wk].includes(dayKey)) data[wk].push(dayKey);
    localStorage.setItem('ironperiod_weeks', JSON.stringify(data));
  } catch { /* ignore */ }
}

// ---------- Workout ----------
function startWorkout(dayKey) {
  currentDay = dayKey;
  const day = activeProgram.days[dayKey];
  document.getElementById('workout-title').textContent = `${day.name} — Week ${currentWeek}`;
  document.getElementById('workout-subtitle').textContent = day.focus || '';
  renderWorkoutExercises(day);
  showScreen('workout');
}

function phaseIntensityPct() {
  const phases = activeProgram ? activeProgram.phases : [];
  const phase = phases.find(ph => currentWeek >= ph.weeks[0] && currentWeek <= ph.weeks[1]) || phases[0];
  if (!phase || !phase.intensity_pct) return 0.80;
  const arr = phase.intensity_pct;
  return arr[(currentWeek - 1) % arr.length] / 100;
}

function renderWorkoutExercises(day) {
  const container = document.getElementById('workout-exercises');
  container.innerHTML = '';
  const pct = phaseIntensityPct();
  const liftMap = { squat: 'squat', back_squat: 'squat', front_squat: 'squat', deadlift: 'deadlift', bench: 'bench', bench_press: 'bench', overhead_press: 'ohp', ohp: 'ohp', push_press: 'ohp' };

  const all = [...(day.main_exercises || []), ...(day.accessory_exercises || [])];
  all.forEach(ex => {
    const block = document.createElement('div');
    block.className = 'exercise-card';
    const liftKey = liftMap[ex.id];
    let target = '';
    if (liftKey && effectiveMax(liftKey)) {
      const w = roundWeight(effectiveMax(liftKey) * pct);
      target = `${toDisplay(w)} ${profile.units} working weight`;
    } else {
      target = `${ex.sets} × ${ex.reps}`;
    }

    let warmupHTML = '';
    const mains = ['squat', 'deadlift', 'bench', 'overhead_press'];
    const baseKey = ex.id.replace(/_.*$/, '');
    const hasKnownRM = maxes[baseKey] && maxes[baseKey] > 0;
    if (liftKey && hasKnownRM) {
      const rm = maxes[baseKey];
      warmupHTML = [0.40, 0.55, 0.70, 0.85].map(p => {
        const w = roundWeight(rm * p);
        return `<div class="warmup-row"><span class="warmup-label">Warm-up</span><span class="warmup-weight">${toDisplay(w)} ${profile.units}</span><span class="warmup-reps">× 5</span></div>`;
      }).join('');
    } else if (liftKey) {
      const w = roundWeight(effectiveMax(liftKey) * pct);
      warmupHTML = [0.50, 0.65, 0.80].map(p => {
        const ww = roundWeight(w * p);
        return `<div class="warmup-row"><span class="warmup-label">Warm-up</span><span class="warmup-weight">${toDisplay(ww)} ${profile.units}</span><span class="warmup-reps">× 5</span></div>`;
      }).join('');
    }

    block.innerHTML = `
      <div class="exercise-header">
        <h3>${ex.name}</h3>
        <span class="exercise-target">${target}</span>
      </div>
      ${warmupHTML}
      <div class="set-rows" data-ex="${ex.id}"></div>
      <div class="exercise-actions">
        <button class="btn btn-small btn-add-set" data-ex="${ex.id}">+ Set</button>
        <button class="btn btn-small btn-complete" data-ex="${ex.id}">Log Set</button>
      </div>
    `;
    container.appendChild(block);
  });
}

// ---------- History ----------
async function renderHistory() {
  const list = document.getElementById('history-list');
  list.innerHTML = '';
  const workouts = await dbGetAll('workouts');
  if (!workouts.length) {
    list.innerHTML = '<p class="hint center">No workouts logged yet.</p>';
    return;
  }
  workouts.sort((a, b) => b.date - a.date);
  workouts.forEach(w => {
    const el = document.createElement('div');
    el.className = 'history-item';
    const d = new Date(w.date);
    el.innerHTML = `
      <div class="history-date">${d.toLocaleDateString()} ${d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}</div>
      <div class="history-body">${w.dayName || 'Workout'} — ${w.exerciseCount || 0} exercises</div>
    `;
    list.appendChild(el);
  });
}

// ---------- 1RM tracker ----------
function renderRMTracker() {
  const sel = document.getElementById('rm-exercise');
  sel.innerHTML = '';
  for (const lift of ['squat', 'bench', 'deadlift', 'ohp']) {
    const opt = document.createElement('option');
    opt.value = lift;
    opt.textContent = lift.charAt(0).toUpperCase() + lift.slice(1);
    sel.appendChild(opt);
  }
  renderCurrentMaxes();
}

function renderCurrentMaxes() {
  const box = document.getElementById('rm-current');
  box.innerHTML = '';
  for (const lift of ['squat', 'bench', 'deadlift', 'ohp']) {
    const row = document.createElement('div');
    row.className = 'max-row';
    const known = maxes[lift] && maxes[lift] > 0;
    row.innerHTML = `<span>${lift.charAt(0).toUpperCase() + lift.slice(1)}</span><span>${known ? toDisplay(maxes[lift]) + ' ' + profile.units + ' (known)' : '~' + toDisplay(estimatedMax(lift)) + ' ' + profile.units + ' (estimated)'}</span>`;
    box.appendChild(row);
  }
}

function updateMax(lift, value) {
  maxes[lift] = value;
  dbPut('maxes', { id: lift, value });
}

// ---------- Init ----------
async function init() {
  await openDB();

  // load saved profile
  const saved = await dbGetAll('profile');
  if (saved.length) {
    profile = saved.find(p => p.id === 'me') || saved[0];
    const savedMaxes = await dbGetAll('maxes');
    savedMaxes.forEach(m => { maxes[m.id] = m.value; });
  }

  try { await loadPrograms(); } catch (e) { console.error('Failed to load programs', e); }

  const savedWeek = parseInt(localStorage.getItem('ironperiod_week') || '1', 10);
  if (savedWeek > 0) currentWeek = savedWeek;

  // wire buttons
  document.getElementById('btn-save-profile').addEventListener('click', async () => {
    readProfileForm();
    await dbPut('profile', profile);
    for (const [k, v] of Object.entries(maxes)) await dbPut('maxes', { id: k, value: v });
    renderDashboard();
    showScreen('dashboard');
  });

  document.getElementById('btn-week-prev').addEventListener('click', () => {
    if (currentWeek > 1) { currentWeek--; localStorage.setItem('ironperiod_week', currentWeek); renderDashboard(); }
  });
  document.getElementById('btn-week-next').addEventListener('click', () => {
    const maxWeeks = activeProgram ? (activeProgram.weeks || 12) : 12;
    if (currentWeek < maxWeeks) { currentWeek++; localStorage.setItem('ironperiod_week', currentWeek); renderDashboard(); }
  });

  document.getElementById('btn-history').addEventListener('click', () => { renderHistory(); showScreen('history'); });
  document.getElementById('btn-back-hist').addEventListener('click', () => showScreen('dashboard'));

  document.getElementById('btn-rm').addEventListener('click', () => { renderRMTracker(); showScreen('rm'); });
  document.getElementById('btn-back-rm').addEventListener('click', () => { renderDashboard(); showScreen('dashboard'); });

  document.getElementById('btn-settings').addEventListener('click', () => showScreen('settings'));
  document.getElementById('btn-back-set').addEventListener('click', () => showScreen('dashboard'));

  document.getElementById('btn-back-dash').addEventListener('click', () => { renderDashboard(); showScreen('dashboard'); });

  document.getElementById('btn-edit-profile').addEventListener('click', () => { fillProfileForm(); showScreen('profile'); });

  document.getElementById('btn-reset-week').addEventListener('click', () => {
    currentWeek = 1;
    localStorage.setItem('ironperiod_week', 1);
    renderDashboard();
    showScreen('dashboard');
  });

  document.getElementById('btn-clear-data').addEventListener('click', async () => {
    if (!confirm('Clear all data? This cannot be undone.')) return;
    await dbDelete('profile', 'me');
    const allMaxes = await dbGetAll('maxes');
    for (const m of allMaxes) await dbDelete('maxes', m.id);
    localStorage.removeItem('ironperiod_week');
    localStorage.removeItem('ironperiod_weeks');
    profile = null;
    maxes = {};
    showScreen('profile');
  });

  // live level preview
  ['user-gender', 'user-age', 'user-bodyweight', 'rm-squat', 'rm-bench', 'rm-deadlift'].forEach(id => {
    document.getElementById(id).addEventListener('input', updateLevelPreview);
  });

  // finish workout
  document.getElementById('btn-finish-workout').addEventListener('click', async () => {
    if (!currentDay || !activeProgram) return;
    const day = activeProgram.days[currentDay];
    const exCount = (day.main_exercises || []).length + (day.accessory_exercises || []).length;
    await dbPut('workouts', { date: Date.now(), dayKey: currentDay, dayName: day.name, exerciseCount: exCount });
    markDayDone(currentDay);
    renderDashboard();
    showScreen('dashboard');
  });

  // 1RM calc
  document.getElementById('btn-calc-rm').addEventListener('click', () => {
    const lift = document.getElementById('rm-exercise').value;
    const w = parseFloat(document.getElementById('rm-weight').value);
    const r = parseInt(document.getElementById('rm-reps').value, 10);
    if (!w || w <= 0) { alert('Enter a weight'); return; }
    const oneRM = calc1RM(w, r || 1);
    updateMax(lift, oneRM);
    const box = document.getElementById('rm-result');
    box.style.display = 'block';
    box.innerHTML = `Estimated 1RM for ${lift}: <strong>${toDisplay(oneRM)} ${profile.units}</strong>. Program weights updated.`;
    renderCurrentMaxes();
  });

  // initial screen
  if (profile) {
    fillProfileForm();
    renderDashboard();
    showScreen('dashboard');
  } else {
    showScreen('profile');
  }
}

document.addEventListener('DOMContentLoaded', init);