import { Command } from 'commander'
import { execa } from 'execa'
import getPort, { portNumbers } from 'get-port'
import chalk from 'chalk'
import ora from 'ora'
import { setSession } from '../../registry/store.js'
import { waitForHealth, makeClient } from '../../registry/health.js'

const PORT_MIN = 4100
const PORT_MAX = 4200

export function registerOpencodeCommand(program: Command): void {
  program
    .command('opencode')
    .description('Start an OpenCode session with a relay role')
    .requiredOption('--role <name>', 'Role name for this session (e.g. frontend, backend)')
    .option('--dir <path>', 'Working directory for the session')
    .action(async (opts: { role: string; dir?: string }) => {
      const role = opts.role
      const dir = opts.dir ?? process.cwd()

      const spinner = ora()

      spinner.start(`Allocating port for role: ${chalk.cyan(role)}`)
      const port = await getPort({ port: portNumbers(PORT_MIN, PORT_MAX) })
      spinner.succeed(`Port allocated: ${chalk.green(port)}`)

      spinner.start(`Spawning OpenCode server on port ${port}`)

      const serverProcess = execa('opencode', ['serve', '--port', String(port)], {
        cwd: dir,
        detached: false,
        stdio: 'pipe',
      })

      const pid = serverProcess.pid ?? 0

      serverProcess.catch((err) => {
        // Only log if it wasn't a deliberate kill
        if (err.signal !== 'SIGTERM') {
          console.error(chalk.red(`\nOpenCode server exited unexpectedly: ${err.message}`))
        }
      })

      spinner.text = `Waiting for server to become healthy on port ${port}...`
      const healthy = await waitForHealth(port, 10_000)

      if (!healthy) {
        spinner.fail('OpenCode server did not become healthy within 10 seconds')
        serverProcess.kill()
        process.exit(1)
      }

      spinner.succeed(`Server healthy on port ${port}${pid ? ` (pid: ${pid})` : ''}`)

      // Discover the initial session ID (may be empty on a fresh server)
      let sessionId = ''
      try {
        const client = makeClient(port)
        const { data: sessions } = await client.session.list()
        if (sessions && sessions.length > 0) {
          sessionId = sessions[0].id
        }
      } catch {
        // Expected on a brand-new server with no sessions yet
      }

      setSession(role, {
        port,
        pid,
        sessionId,
        directory: dir,
        startedAt: new Date().toISOString(),
        lastCompacted: null,
      })

      console.log(chalk.green(`\n✓ Registered: role "${chalk.bold(role)}" → port ${chalk.bold(port)}`))
      if (sessionId) console.log(chalk.dim(`  session id: ${sessionId}`))
      console.log(chalk.dim(`  directory:  ${dir}`))
      console.log()

      // Kill the server on explicit SIGTERM only
      // (when TUI exits naturally, we leave the server running)
      process.on('SIGTERM', () => {
        serverProcess.kill('SIGTERM')
        process.exit(0)
      })

      console.log(chalk.dim('Launching OpenCode TUI — press q or Ctrl+C inside the TUI to exit.'))
      console.log()

      try {
        await execa('opencode', ['attach', `http://localhost:${port}`], {
          stdio: 'inherit',
          cwd: dir,
        })
      } catch {
        // TUI exited via Ctrl+C or q — expected
      }

      console.log()
      console.log(chalk.dim(`TUI closed. Server still running on port ${port}.`))
      console.log(chalk.dim(`Run ${chalk.white('relay list')} to see all registered sessions.`))
    })
}
