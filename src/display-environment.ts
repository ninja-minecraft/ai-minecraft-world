import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function resolveX11Environment(
  managerEnvironment: string,
  current: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const values = new Map(
    managerEnvironment.split("\n").map((line) => {
      const separator = line.indexOf("=");
      return separator < 0 ? ["", ""] : [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );
  const display = values.get("DISPLAY") || current.DISPLAY;
  const authority = values.get("XAUTHORITY") || current.XAUTHORITY;
  if (!display || !authority) {
    throw new Error("The graphical session has not published DISPLAY and XAUTHORITY yet.");
  }
  return { ...current, DISPLAY: display, XAUTHORITY: authority };
}

export async function getX11Environment(): Promise<NodeJS.ProcessEnv> {
  const { stdout } = await execFileAsync("systemctl", ["--user", "show-environment"], { timeout: 5000 });
  return resolveX11Environment(stdout, process.env);
}
