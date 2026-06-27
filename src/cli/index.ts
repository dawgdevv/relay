import { Command } from 'commander'
import { registerOpencodeCommand } from './commands/opencode.js'
import { registerListCommand } from './commands/list.js'
import { registerConnectCommand } from './commands/connect.js'
import { registerStatusCommand } from './commands/status.js'
import { registerHistoryCommand } from './commands/history.js'

const program = new Command()

program
  .name('relay')
  .description('Coordination for independently-driven OpenCode sessions')
  .version('0.1.0')

registerOpencodeCommand(program)
registerListCommand(program)
registerConnectCommand(program)
registerStatusCommand(program)
registerHistoryCommand(program)

program.parse()
