/**
 * The program behind the command an AI uses for the team board. `openBoard` writes it out as a file
 * of its own, so it can't use anything from outside this function.
 */
export async function boardCommand(port: number, key: string): Promise<void> {
  const help = `The team board, shared by every AI on this project.
  (nothing)              the latest posts, lanes, who has which files, and who is working
  lanes                  who is responsible for what
  team                   everyone's role and tasks, and what they are doing right now
  post "text"            say something to the team; name an AI with @Name. Reads stdin without text
  take <path>...         tell the others you're working on these files or folders
  release <path>...      give them back
`;
  const [action = "read", ...rest] = process.argv.slice(2);
  if (!["read", "team", "lanes", "post", "take", "release"].includes(action)) {
    process.stdout.write(help);
    if (!/^(?:--?h(?:elp)?|help)$/.test(action)) process.exitCode = 1;
    return;
  }
  let text = rest.join(" ");
  if (action === "post" && !text && !process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
  }
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ action, text, targets: rest }),
      signal: AbortSignal.timeout(20_000)
    });
  } catch {
    process.stderr.write("The team board isn't reachable right now. Go on with your work and report at the end.\n");
    process.exitCode = 1;
    return;
  }
  const answer = `${(await res.text()).trim()}\n`;
  if (!res.ok) process.exitCode = 1;
  (res.ok ? process.stdout : process.stderr).write(answer);
}
