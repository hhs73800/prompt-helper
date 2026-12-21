// 뮤리 작업 큐 테스트 — Google Drive 를 메모리 속 가짜(mock)로 바꿔서 실행
// 실행: npm test   (또는 node --test tests/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const code = html.slice(html.indexOf('/* MURI-CORE-BEGIN'), html.indexOf('/* MURI-CORE-END */'));
const ctx = vm.createContext({ crypto: globalThis.crypto, TextEncoder, URLSearchParams, Uint8Array, setTimeout, clearTimeout, console });
vm.runInContext(code + '\nglobalThis.MuriCore = MuriCore;', ctx);
const M = ctx.MuriCore;

const PNG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 1, 2, 3]);
const FOLDER = 'application/vnd.google-apps.folder';

/* ---------- 가짜 Drive ---------- */
class MockDrive {
  constructor() { this.files = {}; this.n = 0; this.calls = []; this.failRename = false; this.pageSize = 2; }
  add(name, parent, { folder, content } = {}) {
    const id = 'f' + (++this.n);
    this.files[id] = { id, name, parent, mimeType: folder ? FOLDER : 'application/octet-stream', content, trashed: false };
    return this.files[id];
  }
  // 페이지 나누기를 흉내 내서 list 가 여러 쪽을 모으는지도 확인
  async _page(parent, opts, token) {
    const all = Object.values(this.files).filter(f => f.parent === parent && !f.trashed
      && (opts.name == null || f.name === opts.name)
      && (opts.folder === undefined || (opts.folder ? f.mimeType === FOLDER : f.mimeType !== FOLDER)));
    const start = Number(token || 0);
    return { files: all.slice(start, start + this.pageSize), nextPageToken: start + this.pageSize < all.length ? String(start + this.pageSize) : '' };
  }
  async list(parent, opts = {}) {
    this.calls.push(['list', parent, opts.name]);
    const out = []; let t = '';
    do { const r = await this._page(parent, opts, t); out.push(...r.files); t = r.nextPageToken; } while (t);
    return out.map(f => ({ id: f.id, name: f.name, mimeType: f.mimeType }));
  }
  async createFolder(name, parent) { this.calls.push(['createFolder', name]); return this.add(name, parent, { folder: true }); }
  async uploadText(name, parent, text) { this.calls.push(['upload', name]); return this.add(name, parent, { content: text }); }
  async rename(id, name) {
    this.calls.push(['rename', this.files[id].name, name]);
    if (this.failRename) throw new M.MuriError('network', null, 'rename failed');
    this.files[id].name = name; return { id, name };
  }
  async readText(id) { return String(this.files[id].content); }
  async readBytes(id) { const c = this.files[id].content; return c instanceof Uint8Array ? c : new TextEncoder().encode(String(c)); }
  byName(name, parent) { return Object.values(this.files).find(f => f.name === name && (!parent || f.parent === parent)); }
}
class MemStorage { constructor() { this.m = {}; } getItem(k) { return k in this.m ? this.m[k] : null; } setItem(k, v) { this.m[k] = String(v); } }

function setup({ storage, drive, now } = {}) {
  drive = drive || new MockDrive();
  const root = drive.byName('MuriJobs') || drive.add('MuriJobs', null, { folder: true });
  const inbox = drive.byName('inbox') || drive.add('inbox', root.id, { folder: true });
  const outbox = drive.byName('outbox') || drive.add('outbox', root.id, { folder: true });
  storage = storage || new MemStorage();
  const store = new M.JobStore(storage);
  const saved = {}; const timers = []; const logs = [];
  let clock = now || new Date('2026-12-21T11:30:00');
  const svc = new M.MuriJobs({
    drive, store,
    settings: () => ({ inboxFolderId: inbox.id, outboxFolderId: outbox.id, pollSec: 20, timeoutMin: 30 }),
    now: () => clock,
    log: (id, step, msg) => logs.push(`${id} ${step} ${msg}`),
    onImage: async (job, c, bytes, mime) => { saved[c.character_id] = { bytes, mime, job_id: job.job_id }; return `assets/characters/${c.character_id}.png`; },
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: t => { t.cleared = true; }
  });
  return { drive, inbox, outbox, store, svc, saved, timers, logs, storage, advance: ms => { clock = new Date(clock.getTime() + ms); } };
}
const chars2 = () => [
  { character_id: 'character-01', name: '보리', image_prompt: '푹신한 고양이 캐릭터, 전신', output_filename: 'character-01.png', local_id: 'a1' },
  { character_id: 'character-02', name: '콩이', image_prompt: '동글동글 강아지 캐릭터, 전신', output_filename: 'character-02.png', local_id: 'b2' }
];
function putResult(t, jobId, result, images = {}) {
  const folder = t.drive.byName(jobId, t.outbox.id) || t.drive.add(jobId, t.outbox.id, { folder: true });
  for (const [name, bytes] of Object.entries(images)) t.drive.add(name, folder.id, { content: bytes });
  if (result) t.drive.add('result.json', folder.id, { content: typeof result === 'string' ? result : JSON.stringify(result) });
  return folder;
}
const result = (jobId, status, results) => ({ job_id: jobId, type: 'character_image_prompts_to_gemini', status, summary: 's', results, next_action: 'program_can_continue' });

test('1. 캐릭터 2개로 job.json 이 정확한 형식으로 만들어진다', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  assert.match(job.job_id, /^20261221-113000-project001-character-images-[0-9a-f]{6}$/);
  const folder = t.drive.byName(job.job_id, t.inbox.id);
  assert.ok(folder, 'inbox/<job_id> 폴더');
  const file = t.drive.byName('job.json', folder.id);
  const parsed = JSON.parse(file.content);
  assert.deepEqual(parsed, {
    job_id: job.job_id, type: 'character_image_prompts_to_gemini', status: 'pending', project_id: 'project001',
    input: { characters: [
      { character_id: 'character-01', name: '보리', image_prompt: '푹신한 고양이 캐릭터, 전신', output_filename: 'character-01.png' },
      { character_id: 'character-02', name: '콩이', image_prompt: '동글동글 강아지 캐릭터, 전신', output_filename: 'character-02.png' }] },
    constraints: { provider: 'gemini', images_per_character: 1, preserve_prompt_text: true, max_regenerations: 0,
      approval_required: ['regeneration', 'prompt_rewrite', 'upload', 'publish', 'delete', 'payment'] },
    output: { destination: `MuriJobs/outbox/${job.job_id}/`, result_file: 'result.json' }
  });
  // 로컬 기록: 해시·시각·상태, 로그에는 프롬프트 원문 없음
  const rec = t.store.get(job.job_id);
  assert.equal(rec.project_id, 'project001');
  assert.ok(rec.submitted_at);
  assert.equal(rec.prompt_hashes['character-01'].length, 64);
  assert.equal(rec.phase, 'waiting_muri');
  assert.ok(!t.logs.join('\n').includes('푹신한'), '로그에 프롬프트 원문이 없어야 함');
});

test('1-1. 보내기 전 검증 (빈 목록, 중복 id, 빈 프롬프트, 위험한 파일 이름)', async () => {
  const t = setup();
  await assert.rejects(t.svc.submit('p', []), e => e.kind === 'validation');
  const dup = chars2(); dup[1].character_id = 'character-01';
  await assert.rejects(t.svc.submit('p', dup), e => e.kind === 'validation' && /겹쳐요/.test(e.message));
  const empty = chars2(); empty[0].image_prompt = '  ';
  await assert.rejects(t.svc.submit('p', empty), e => /비어 있어요/.test(e.message));
  const bad = chars2(); bad[0].output_filename = '../evil.png';
  await assert.rejects(t.svc.submit('p', bad), e => /안전하지/.test(e.message));
  const sameFile = chars2(); sameFile[1].output_filename = 'CHARACTER-01.png';
  await assert.rejects(t.svc.submit('p', sameFile), e => /겹쳐요/.test(e.message));
  assert.equal(t.drive.calls.length, 0, 'Drive 에는 아무것도 안 올림');
});

test('2. job.json.uploading → job.json 이름이 바뀐 뒤에만 제출 완료', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  const order = t.drive.calls.filter(c => c[0] !== 'list').map(c => c.join(':'));
  assert.deepEqual(order, [`createFolder:${job.job_id}`, 'upload:job.json.uploading', 'rename:job.json.uploading:job.json']);
  assert.equal(job.phase, 'waiting_muri');

  const t2 = setup(); t2.drive.failRename = true;
  await assert.rejects(t2.svc.submit('project001', chars2()));
  const rec = t2.store.all()[0];
  assert.equal(rec.phase, 'submit_failed');
  assert.equal(rec.submitted_at, null, '이름 바꾸기 실패면 제출 완료가 아님');
  assert.ok(t2.drive.byName('job.json.uploading'), '.uploading 상태로 남아 뮤리가 읽지 않음');
});

test('3. result.json 이 없으면 대기 상태 유지 (status.json 없으면 뮤리 확인 대기 중)', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  let r = await t.svc.check(job.job_id);
  assert.equal(r.phase, 'waiting_muri');
  putResult(t, job.job_id, null);              // 결과 폴더는 생겼지만 status.json 은 아직 없음
  r = await t.svc.tick(job.job_id);
  assert.equal(r.phase, 'waiting_muri');
  assert.equal(r.error, null, '실패로 보지 않음');
  assert.ok(M.isActive(r));
  assert.equal(t.timers.at(-1).ms, 20000, '계속 확인 예약');
});

const statusJson = (jobId, o) => JSON.stringify(Object.assign({ job_id: jobId, type: 'character_image_prompts_to_gemini', status: 'running',
  started_at: '2026-12-21T11:35:00+09:00', updated_at: '2026-12-21T11:43:30+09:00', total_count: 2, completed_count: 0, success_count: 0, failure_count: 0, current_character_id: 'character-01' }, o));
function setStatus(t, jobId, o) {
  const folder = t.drive.byName(jobId, t.outbox.id) || t.drive.add(jobId, t.outbox.id, { folder: true });
  const f = t.drive.byName('status.json', folder.id);
  if (f) f.content = statusJson(jobId, o); else t.drive.add('status.json', folder.id, { content: statusJson(jobId, o) });
}

test('3-1. status.json 의 completed_count 가 늘면 진행 표시가 바뀜', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  setStatus(t, job.job_id, { completed_count: 0, current_character_id: 'character-01', unknown_extra: { a: 1 } });
  let r = await t.svc.check(job.job_id);
  assert.equal(r.phase, 'generating');
  assert.equal(r.progress.completed_count, 0); assert.equal(r.progress.total_count, 2);
  assert.equal(r.progress.current_character_id, 'character-01');
  assert.equal(r.error, null, '모르는 추가 필드는 오류 아님');
  setStatus(t, job.job_id, { completed_count: 1, success_count: 1, current_character_id: 'character-02', updated_at: '2026-12-21T11:47:30+09:00' });
  r = await t.svc.check(job.job_id);
  assert.equal(r.progress.completed_count, 1);
  assert.equal(r.progress.success_count, 1);
  assert.equal(r.progress.current_character_id, 'character-02');
});

test('3-2. status.json 의 job_id·type 이 다르면 무시하고 로그만 남김', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  setStatus(t, job.job_id, { job_id: '다른-작업', completed_count: 1 });
  const r = await t.svc.check(job.job_id);
  assert.equal(r.progress, undefined);
  assert.equal(r.phase, 'waiting_muri');
  assert.ok(t.logs.some(l => /status\.json 작업 번호\/종류가 달라서 무시/.test(l)));
});

test('4. done 결과면 이미지 2개를 받아 각 캐릭터에 연결', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  putResult(t, job.job_id, result(job.job_id, 'done', [
    { character_id: 'character-01', name: '보리', status: 'done', image_file: 'character-01.png', error: null },
    { character_id: 'character-02', name: '콩이', status: 'done', image_file: 'character-02.png', error: null }
  ]), { 'character-01.png': PNG, 'character-02.png': PNG });
  const r = await t.svc.check(job.job_id);
  assert.equal(r.phase, 'done');
  assert.deepEqual(Object.keys(t.saved).sort(), ['character-01', 'character-02']);
  assert.equal(t.saved['character-01'].mime, 'image/png');
  assert.equal(r.results['character-02'].saved_path, 'assets/characters/character-02.png');
  assert.ok(r.results['character-01'].saved_at);
});

test('4-1. 빈 파일·이미지 아닌 파일은 성공으로 치지 않음', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  putResult(t, job.job_id, result(job.job_id, 'done', [
    { character_id: 'character-01', status: 'done', image_file: 'character-01.png' },
    { character_id: 'character-02', status: 'done', image_file: 'character-02.png' }
  ]), { 'character-01.png': new TextEncoder().encode('<html>not an image</html>'), 'character-02.png': new Uint8Array(0) });
  const r = await t.svc.check(job.job_id);
  assert.equal(r.phase, 'partial_failed');
  assert.match(r.results['character-01'].download_error, /이미지 파일이 아니/);
  assert.match(r.results['character-02'].download_error, /비어/);
  assert.deepEqual(t.saved, {});
});

test('5. partial_failed: 성공한 이미지만 저장하고 실패 캐릭터·이유를 남김', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  putResult(t, job.job_id, result(job.job_id, 'partial_failed', [
    { character_id: 'character-01', status: 'done', image_file: 'character-01.png', error: null },
    { character_id: 'character-02', status: 'failed', image_file: null, error: '제미나이가 안전 정책으로 거절' }
  ]), { 'character-01.png': PNG });
  const r = await t.svc.check(job.job_id);
  assert.equal(r.phase, 'partial_failed');
  assert.deepEqual(Object.keys(t.saved), ['character-01']);
  assert.equal(r.results['character-02'].error, '제미나이가 안전 정책으로 거절');
  assert.ok(!M.isActive(r));
});

for (const st of ['needs_approval', 'failed']) {
  test(`6. ${st}: 자동 재제출하지 않음`, async () => {
    const t = setup();
    const job = await t.svc.submit('project001', chars2());
    putResult(t, job.job_id, result(job.job_id, st, [{ character_id: 'character-01', status: st, error: '제미나이 로그인 필요' }]));
    const before = t.drive.calls.filter(c => c[0] === 'createFolder' || c[0] === 'upload').length;
    const timersBefore = t.timers.length;
    const r = await t.svc.tick(job.job_id);
    assert.equal(r.phase, st);
    const after = t.drive.calls.filter(c => c[0] === 'createFolder' || c[0] === 'upload').length;
    assert.equal(after, before, '새 작업을 올리지 않음');
    assert.equal(t.timers.length, timersBefore, '더 이상 자동 확인도 예약하지 않음');
    assert.equal(t.store.all().length, 1);
    // 사용자가 다시 보내면 새 job_id
    const again = await t.svc.submit('project001', chars2());
    assert.notEqual(again.job_id, job.job_id);
  });
}

test('6-1. 전체 경과가 30분을 넘어도 updated_at 이 최근이면 정상 진행', async () => {
  const t = setup({ now: new Date('2026-12-21T11:30:00+09:00') });
  const job = await t.svc.submit('project001', chars2());
  t.advance(50 * 60000);                         // 12:20 (보낸 지 50분)
  setStatus(t, job.job_id, { completed_count: 1, updated_at: '2026-12-21T12:10:00+09:00' });   // 10분 전 소식
  const r = await t.svc.tick(job.job_id);
  assert.equal(r.overdue, false);
  assert.equal(r.phase, 'generating');
  assert.ok(t.timers.at(-1).ms <= 30000, '계속 확인');
});

test('6-1b. updated_at 이 30분 넘게 멈추면 재제출 없이 "오래 멈춤" 표시, 소식이 오면 다시 진행', async () => {
  const t = setup({ now: new Date('2026-12-21T11:30:00+09:00') });
  const job = await t.svc.submit('project001', chars2());
  setStatus(t, job.job_id, { completed_count: 1, updated_at: '2026-12-21T11:40:00+09:00' });
  t.advance(41 * 60000);                         // 12:11 → 마지막 소식에서 31분
  const timers = t.timers.length;
  let r = await t.svc.tick(job.job_id);
  assert.equal(r.overdue, true);
  assert.ok(M.isActive(r), '진행 중으로 취급 (중복 제출 막음)');
  assert.equal(t.timers.length, timers, '자동 확인 멈춤');
  assert.equal(t.drive.calls.filter(c => c[0] === 'upload').length, 1, '재제출 없음');
  // 나중에 다시 열었더니 뮤리가 다시 움직였음
  setStatus(t, job.job_id, { completed_count: 2, updated_at: '2026-12-21T12:10:30+09:00' });
  r = await t.svc.tick(job.job_id);
  assert.equal(r.overdue, false);
  // status.json 도 없이 30분 넘게 아무 소식 없으면 제출 시각 기준으로 멈춤
  const t2 = setup({ now: new Date('2026-12-21T11:30:00+09:00') });
  const job2 = await t2.svc.submit('project001', chars2());
  t2.advance(31 * 60000);
  r = await t2.svc.tick(job2.job_id);
  assert.equal(r.overdue, true);
  assert.equal(r.phase, 'waiting_muri');
});

test('6-2. 네트워크 오류면 확인 간격이 점점 늘어남 (백오프)', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  const origList = t.drive.list.bind(t.drive);
  t.drive.list = async () => { throw new M.MuriError('network'); };
  await t.svc.tick(job.job_id); const d1 = t.timers.at(-1).ms;
  await t.svc.tick(job.job_id); const d2 = t.timers.at(-1).ms;
  assert.ok(d1 >= 20000 && d2 > d1, `${d1} < ${d2}`);
  assert.equal(t.store.get(job.job_id).error.kind, 'network');
  t.drive.list = origList;
  await t.svc.tick(job.job_id);
  assert.equal(t.timers.at(-1).ms, 20000, '성공하면 원래 간격');
});

test('6-3. 인증 만료·JSON 오류·작업 번호 불일치를 구분', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  const orig = t.drive.list.bind(t.drive);
  t.drive.list = async () => { throw new M.MuriError('auth'); };
  let r = await t.svc.tick(job.job_id);
  assert.equal(r.error.kind, 'auth'); assert.equal(r.paused, 'auth');
  t.drive.list = orig;
  putResult(t, job.job_id, '{"job_id": "깨진');
  r = await t.svc.check(job.job_id);
  assert.equal(r.error.kind, 'json'); assert.ok(M.isActive(r), '한두 번은 올라가는 중일 수 있어 기다림');
  const t2 = setup();
  const job2 = await t2.svc.submit('project001', chars2());
  putResult(t2, job2.job_id, result('다른-작업', 'done', []));
  r = await t2.svc.check(job2.job_id);
  assert.equal(r.phase, 'failed'); assert.equal(r.error.kind, 'json');
});

test('7. 프로그램을 다시 켜도 진행 중 job_id 확인을 이어감', async () => {
  const storage = new MemStorage();
  const t1 = setup({ storage });
  const job = await t1.svc.submit('project001', chars2());
  // 껐다 켬: 같은 저장소, 새 서비스
  const t2 = setup({ storage, drive: t1.drive });
  const resumed = t2.svc.resumeAll();
  assert.deepEqual([...resumed], [job.job_id]);
  setStatus(t2, job.job_id, { completed_count: 1 });
  await t2.timers.at(-1).fn();
  assert.equal(t2.store.get(job.job_id).progress.completed_count, 1, '재시작 후 status.json 확인');
  putResult(t2, job.job_id, result(job.job_id, 'done', [
    { character_id: 'character-01', status: 'done', image_file: 'character-01.png' },
    { character_id: 'character-02', status: 'done', image_file: 'character-02.png' }
  ]), { 'character-01.png': PNG, 'character-02.png': PNG });
  await t2.timers.at(-1).fn();
  assert.equal(t2.store.get(job.job_id).phase, 'done');
});

test('8. 같은 프로젝트에 진행 중 작업이 있으면 중복 제출을 막음 (명시적으로 새 작업만 허용)', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  await assert.rejects(t.svc.submit('project001', chars2()), e => e.kind === 'duplicate' && e.job.job_id === job.job_id);
  assert.equal(t.drive.calls.filter(c => c[0] === 'upload').length, 1);
  const other = await t.svc.submit('project002', chars2());
  assert.ok(other.job_id.includes('project002'), '다른 프로젝트는 상관없음');
  const forced = await t.svc.submit('project001', chars2(), { force: true });
  assert.notEqual(forced.job_id, job.job_id);
  assert.equal(t.store.get(job.job_id).cancelled, true);
  assert.equal(t.store.activeFor('project001').job_id, forced.job_id);
});

test('job_id 는 다시 쓰지 않음', () => {
  const used = new Set(['20261221-113000-p-character-images-aaaaaa']);
  let n = 0; const rand = () => (n++ === 0 ? 'aaaaaa' : 'bbbbbb');
  assert.equal(M.makeJobId('p', new Date('2026-12-21T11:30:00'), used, rand), '20261221-113000-p-character-images-bbbbbb');
});

test('로컬 취소는 이 화면 대기만 멈춤', async () => {
  const t = setup();
  const job = await t.svc.submit('project001', chars2());
  const r = t.svc.cancelLocal(job.job_id);
  assert.equal(r.phase, 'cancelled');
  assert.match(r.note, /계속될 수 있어요/);
  assert.equal(t.drive.byName('job.json').trashed, false, 'inbox 파일은 지우지 않음');
});

test('실제 DriveClient: 페이지네이션·trashed=false·오류 구분', async () => {
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer TEST');
    const u = new URL(url);
    if (u.pathname.endsWith('/files') && init.method === 'GET') {
      const tok = u.searchParams.get('pageToken');
      const body = tok ? { files: [{ id: '2', name: 'b' }] } : { files: [{ id: '1', name: 'a' }], nextPageToken: 'P2' };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }
    return { ok: false, status: Number(u.searchParams.get('code') || 500), text: async () => '{"error":{"errors":[{"reason":"x"}]}}' };
  };
  const d = new M.DriveClient(() => 'TEST', fetchImpl);
  const files = await d.list('inbox1', { name: "o'k" });
  assert.deepEqual([...files.map(f => f.id)], ['1', '2']);
  const q = new URL(urls[0]).searchParams.get('q');
  assert.match(q, /trashed=false/); assert.match(q, /name='o\\'k'/);
  for (const [code, kind] of [[401, 'auth'], [403, 'permission'], [404, 'not_found'], [503, 'network']]) {
    await assert.rejects(d._req('GET', `https://www.googleapis.com/drive/v3/x?code=${code}`), e => e.kind === kind);
  }
  const offline = new M.DriveClient(() => 'TEST', async () => { throw new TypeError('Load failed'); });
  await assert.rejects(offline.list('x'), e => e.kind === 'network');
  const noToken = new M.DriveClient(() => '', fetchImpl);
  await assert.rejects(noToken.list('x'), e => e.kind === 'auth');
});
