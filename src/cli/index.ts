import { Command } from "commander";

const program = new Command();

program
  .name("relay")
  .description("Coordination for independently-driven OpenCode sessions")
  .version("0.1.0");

program.parse();
