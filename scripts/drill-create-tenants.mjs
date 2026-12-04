/**
 * 演练数据准备：创建 N 个租户（用户 + 独立组织 + 1 个项目）。
 *
 * 走的是正常业务流程，不是直接插库：
 *   POST /api/v1/auth/register  → { access_token, organization, user }
 *   POST /api/v1/projects       → { project: { id, public_key }, secret_key_once }
 *
 * 用法：
 *   node scripts/drill-create-tenants.mjs
 *   COUNT=200 node scripts/drill-create-tenants.mjs
 *
 * 产出：drill-tenants-<runId>.json
 *   [{ i, email, password, orgId, token, projectId, publicKey }, ...]
 */

const BASE = process.env.ARGUS_BASE ?? 'http://127.0.0.1:3000';
const COUNT = Number(process.env.COUNT ?? 100);
const PER_ORG_PROJECTS = Number(process.env.PER_ORG_PROJECTS ?? 1);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 4);
const PASSWORD = process.env.DRILL_PASSWORD ?? 'drill-pass-123456';
const RUN_ID = process.env.RUN_ID ?? Date.now().toString(36);

/** 简单并发池：最多同时跑 n 个 */
async function pool(items, n, fn) {
  let cursor = 0;
  const results = new Array(items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

async function jsonOrThrow(res, what) {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${what} 失败 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

/** 一个租户：注册 + 建项目 */
async function createTenant(i) {
  const email = `drill-${RUN_ID}-${i}@drill.local`;

  // ① 注册。同时会建一个以该用户为 owner 的独立组织
  const reg = await fetch(`${BASE}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password: PASSWORD,
      display_name: `drill-${i}`,
      organization_name: `drill-org-${RUN_ID}-${i}`,
    }),
  });
  const regBody = await jsonOrThrow(reg, 'register');
  const token = regBody.access_token;
  if (!token) throw new Error('register 没返回 access_token');

  // ② 建项目（同一个组织可以建多个，这里每个组织建 PER_ORG_PROJECTS 个）
  const projects = [];
  for (let p = 0; p < PER_ORG_PROJECTS; p++) {
    const proj = await fetch(`${BASE}/api/v1/projects`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name: `drill-proj-${i}-${p}`, platform: 'browser' }),
    });
    const projBody = await jsonOrThrow(proj, 'create project');
    if (!projBody.project?.public_key) {
      throw new Error(`项目没返回 public_key: ${JSON.stringify(projBody)}`);
    }
    projects.push({
      projectId: projBody.project.id,
      projectName: projBody.project.name,
      publicKey: projBody.project.public_key,
    });
  }

  return {
    i,
    email,
    password: PASSWORD,
    orgId: regBody.organization?.id,
    orgSlug: regBody.organization?.slug,
    userId: regBody.user?.id,
    token,
    projects,
  };
}

const t0 = Date.now();
console.log(`目标：${BASE}，租户数 ${COUNT}，每组织 ${PER_ORG_PROJECTS} 个项目，并发 ${CONCURRENCY}`);
console.log(`RUN_ID=${RUN_ID}（重复跑会生成不同的邮箱，不会撞 409）\n`);

const done = [];
const failed = [];

await pool(
  Array.from({ length: COUNT }, (_, i) => i + 1),
  CONCURRENCY,
  async (i) => {
    try {
      const r = await createTenant(i);
      done.push(r);
      const n = done.length;
      if (n % 10 === 0 || n === COUNT) {
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`  ✓ ${n}/${COUNT}（${sec}s）`);
      }
    } catch (err) {
      failed.push({ i, error: String(err.message ?? err) });
      console.error(`  ✗ #${i}: ${String(err.message ?? err).slice(0, 160)}`);
    }
  },
);

const outFile = `drill-tenants-${RUN_ID}.json`;
const { writeFileSync } = await import('node:fs');
writeFileSync(
  outFile,
  JSON.stringify(
    { runId: RUN_ID, base: BASE, createdAt: new Date().toISOString(), tenants: done },
    null,
    2,
  ),
);

const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`\n完成：成功 ${done.length}，失败 ${failed.length}，耗时 ${sec}s`);
console.log(`产出：${outFile}`);
console.log(`公钥数量：${done.reduce((s, t) => s + t.projects.length, 0)}`);

if (failed.length > 0) {
  console.log(`\n失败明细（前 5 条）：`);
  failed.slice(0, 5).forEach((f) => console.log(`  #${f.i}: ${f.error}`));
  process.exitCode = 1;
}