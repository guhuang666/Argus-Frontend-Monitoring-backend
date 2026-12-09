/**
 * 种子数据：建一个默认组织 + 项目 + 一把上报密钥，并打印常用 id。
 *
 * ── 为什么是 .cjs 而不是 .ts ──────────────────────────────────────────────
 * Prisma 的 `prisma-client` 生成器产出的是 **TypeScript**（generated/prisma/*.ts），
 * 而它内部的 import 带了 `.js` 后缀（指向尚未编译的 .ts）—— ts-node 直接加载会
 * MODULE_NOT_FOUND（jest 里 mock 掉它也是这个原因）。
 * 所以这里改用 `nest build` 产出的 CJS 版本：dist/generated/prisma/client.js。
 *
 * 代价：跑之前要先 `npm run build`。npm script `seed` 已经把它串好。
 *
 * ── 幂等 ────────────────────────────────────────────────────────────────
 * 按 org.slug / 项目名查，存在就复用，反复跑不会产生重复数据。
 *
 * ── 关于私钥只打印一次（M4-S2）──────────────────────────────────────────
 * 库里只存 sha256，**第二次跑这个脚本就再也拿不到明文私钥了** —— 这是设计，
 * 不是 bug。需要新私钥时的正确做法是新建一把（S2 之后有 `npm run project:new`），
 * 而不是"把旧的读出来"。
 */
const { PrismaClient } = require('../dist/generated/prisma/client')
const { generatePublicKey, generateSecretKey, hashSecret } = require('../dist/src/common/keys')
const { hashPassword } = require('../dist/src/auth/password')

const prisma = new PrismaClient()

const ORG_SLUG = 'argus'
const ORG_NAME = 'Argus'
const PROJECT_NAME = '默认项目'

/** 管理员账号。值来自 .env，缺省值只覆盖"本地第一次跑" */
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? 'admin@argus.local').trim().toLowerCase()
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'argus-admin-2026'

/**
 * 是否强制重置管理员密码（默认：否）。
 *
 * 存在的理由：migrate 容器的命令是 `prisma migrate deploy && node scripts/seed.cjs`，
 * 也就是【每次部署都会跑一遍这个脚本】。默认重置的话，在生产环境改过的密码
 * 会在下一次部署时被悄悄改回 .env 里的值 —— 自动化把"偶尔踩一次"变成了
 * "每次都发生"，而且没有任何提示。
 *
 * 本地忘了密码时手动重置：SEED_RESET_ADMIN_PASSWORD=1 npm run seed
 */
const RESET_ADMIN_PASSWORD = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.SEED_RESET_ADMIN_PASSWORD ?? '')
    .trim()
    .toLowerCase(),
)

async function main() {
  const org = await prisma.organization.upsert({
    where: { slug: ORG_SLUG },
    update: {},
    create: { name: ORG_NAME, slug: ORG_SLUG },
  })

  const existing = await prisma.project.findFirst({
    where: { orgId: org.id, name: PROJECT_NAME },
  })

  const project =
    existing ??
    (await prisma.project.create({
      data: { orgId: org.id, name: PROJECT_NAME },
    }))

  // 已有有效密钥就不动它：重跑 seed 不该让线上 SDK 配置失效
  const activeKey = await prisma.projectKey.findFirst({
    where: { projectId: project.id, revokedAt: null },
    orderBy: { createdAt: 'asc' },
  })

  let created = null
  if (activeKey === null) {
    const publicKey = generatePublicKey()
    const secretKey = generateSecretKey()
    await prisma.projectKey.create({
      data: {
        projectId: project.id,
        publicKey,
        secretKeyHash: hashSecret(secretKey),
        label: 'seed',
      },
    })
    created = { publicKey, secretKey }
  }

  // ── 管理员账号（M4-S4；MVP-B 起用户直接挂 org_id）──────────────────────
  // ⚠️ 默认【不重置密码】：账号不存在时才用它创建；已存在就原样保留。
  //
  // 原来的写法在 update 里带 passwordHash，理由是"本地忘了密码重跑一次就好"。
  // 那个理由在手动跑 seed 时成立，但 migrate 容器每次部署都会执行本脚本 ——
  // 于是线上改过的密码会被部署改回去，而且日志里一句提示都没有。
  // 现在改成显式开关：要重置就 SEED_RESET_ADMIN_PASSWORD=1。
  //
  // MVP-B 之后不再有 organization_members 表：org_id / role 直接写在用户上。
  // update 里仍带 org_id / role / isActive：这几项是幂等的，重跑可以把
  // "老库里的管理员"纠正过来，且不影响任何人已设置的登录密码。
  const existingAdmin = await prisma.user.findUnique({
    where: { email: ADMIN_EMAIL },
    select: { id: true },
  })
  const passwordChanged = existingAdmin === null || RESET_ADMIN_PASSWORD

  // ⚠️ 这里必须【无条件】算一次 hash，不能只在 passwordChanged 时算。
  // Prisma 的 upsert 会同时校验 create 和 update 两个分支的入参 —— 哪怕这次
  // 命中的是 update 分支，create 里少一个必填字段也会直接抛：
  //   Argument `passwordHash` is missing.
  // 后果不只是 seed 失败：migrate 容器退出码非 0 → api/worker 因为
  // depends_on: service_completed_successfully 不会被启动 → 线上不可用。
  // 代价只是一次 hash（约 100ms），远小于这个风险。
  const passwordHash = await hashPassword(ADMIN_PASSWORD)

  const admin = await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: {
      isActive: true,
      orgId: org.id,
      role: 'owner',
      // 只在显式要求重置时才带上密码，否则不动它
      ...(passwordChanged ? { passwordHash } : {}),
    },
    create: {
      email: ADMIN_EMAIL,
      passwordHash,
      displayName: '管理员',
      orgId: org.id,
      role: 'owner',
    },
  })

  console.log(
    JSON.stringify(
      {
        orgId: org.id,
        projectId: project.id,
        reused: existing !== null,
        publicKey: created?.publicKey ?? activeKey.publicKey,
        // null 表示这把私钥早就生成过、明文已不可得
        secretKey: created?.secretKey ?? null,
        secretKeyHint:
          created === null ? '私钥已存在且无法再读出；需要新私钥请新建一把密钥' : '请立即保存，之后不再可读',
        admin: {
          email: ADMIN_EMAIL,
          role: 'owner',
          orgSlug: ORG_SLUG,
          // 只有本次真的设置/重置了密码才打印明文。
          // 否则会让人误以为"刚才密码被改成了这个"，其实一个字都没动 ——
          // 而"以为密码是 X、实际是 Y"是登录不上去时最难查的一种情况。
          passwordChanged,
          password: passwordChanged ? ADMIN_PASSWORD : null,
        },
      },
      null,
      2,
    ),
  )
}

main()
  .catch((err) => {
    console.error('seed 失败：', err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
