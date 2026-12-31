// Copies the factory skills from factories-hub into .claude/skills/, its state machine to
// .claude/state-machine.md, and the scripts of hub-template/scripts/ into scripts/, so the hub carries them
// in git. The skills and the scripts read the same task files, so they change together. It also makes the links for agents other
// than Claude Code, AGENTS.md to CLAUDE.md and .agents/skills to .claude/skills, when they are missing.
// The commit they came from is written to `skills.commit` in factory.json. Review the diff, then commit it.
// Change a skill or a script in factories-hub, not in the hub: this script overwrites the hub's copy.
//
//   node scripts/update-skills.mjs                the latest commit of skills.ref
//   node scripts/update-skills.mjs --from <path>  a local factories-hub clone, as it is on disk
//   node scripts/update-skills.mjs --force        overwrite uncommitted changes to the skills
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const HUB = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const SKILLS = ['intake', 'probe', 'build', 'accept', 'triage', 'release', 'research', 'retro', 'writing-for-agents', 'diagnosing-bugs', 'score']
const STATE_MACHINE = '.claude/state-machine.md'
// Codex, OpenCode, Pi and Antigravity read AGENTS.md and .agents/skills; Claude Code reads CLAUDE.md and
// .claude/skills. The links are relative, so they work in each clone and worktree of the hub.
const LINKS = [['AGENTS.md', 'CLAUDE.md'], ['.agents/skills', '../.claude/skills']]
const FORCE = process.argv.includes('--force')
const fromIndex = process.argv.indexOf('--from')
const FROM = fromIndex === -1 ? null : resolve(process.argv[fromIndex + 1])

const configPath = join(HUB, 'factory.json')
const config = JSON.parse(readFileSync(configPath, 'utf8'))

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${result.stderr}`)
  return result.stdout.trim()
}

// the hub's own changes to a skill or a script would be lost, so they stop the update
const changed = [...SKILLS.map((skill) => `.claude/skills/${skill}`), STATE_MACHINE, 'scripts'].filter((path) => git(['status', '--porcelain', '--', path], HUB) !== '')
if (changed.length && !FORCE) {
  console.error(`Uncommitted changes in ${changed.join(', ')}. Commit or discard them, or pass --force.`)
  process.exit(1)
}

// the source: a local clone as it is, or a fresh shallow clone of skills.ref
let source = FROM
let tmp = null
if (!source) {
  tmp = mkdtempSync(join(tmpdir(), 'factories-hub-'))
  git(['clone', '--quiet', '--depth', '1', '--branch', config.skills.ref ?? 'main', config.skills.repo, tmp])
  source = tmp
}
let commit = git(['rev-parse', 'HEAD'], source)
if (FROM && git(['status', '--porcelain', '--', 'skills', 'state-machine.md', 'hub-template/scripts'], source) !== '') commit += '-dirty'

for (const skill of SKILLS) {
  const from = join(source, 'skills', skill)
  if (!existsSync(from)) throw new Error(`${from} does not exist`)
  const to = join(HUB, '.claude/skills', skill)
  rmSync(to, { recursive: true, force: true })
  cpSync(from, to, { recursive: true })
}
cpSync(join(source, 'state-machine.md'), join(HUB, STATE_MACHINE))
// each script of the template, this one too: a script that the hub added itself stays
const scripts = readdirSync(join(source, 'hub-template/scripts')).filter((file) => file.endsWith('.mjs'))
mkdirSync(join(HUB, 'scripts'), { recursive: true })
for (const file of scripts) cpSync(join(source, 'hub-template/scripts', file), join(HUB, 'scripts', file))
if (tmp) rmSync(tmp, { recursive: true, force: true })

for (const [link, target] of LINKS) {
  const path = join(HUB, link)
  if (lstatSync(path, { throwIfNoEntry: false })) continue
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)
}

// only the commit line changes, so the rest of factory.json keeps its layout
const text = readFileSync(configPath, 'utf8')
const updated = /"commit":\s*"[^"]*"/.test(text)
  ? text.replace(/"commit":\s*"[^"]*"/, `"commit": "${commit}"`)
  : text.replace(/("ref":\s*"[^"]*")/, `$1,\n    "commit": "${commit}"`)
writeFileSync(configPath, updated)

console.log(`Copied ${SKILLS.join(', ')}, the state machine and the scripts from ${FROM ?? config.skills.repo} at ${commit}`)
console.log(git(['status', '--short', '--', '.claude/skills', STATE_MACHINE, 'scripts', 'factory.json', ...LINKS.map(([link]) => link)], HUB) || 'No changes')
