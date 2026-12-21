/**
 * Minimal custom scenario example.
 *
 * Notice `ctx.browser` is intentionally restricted — it NEVER exposes the raw
 * Playwright `page`, DOM, ARIA labels, or URLs. Your scenario stays 100% blind.
 *
 * Run with:
 *   user-stampede run examples/stampede.yaml --scenario ./examples/custom-scenario.mjs --model-url http://127.0.0.1:8787
 */

export async function run(ctx) {
  const results = [];

  for (const task of ctx.tasks) {
    await ctx.browser.goto("/");
    const shot = await ctx.browser.shot("markers");
    const decision = await ctx.model.decide({
      shot,
      goal: task.goal,
      history: [],
      allowHover: false,
      allowDone: false,
    });

    if (decision.action.type === "click_marker") {
      await ctx.browser.clickMarker(decision.action.marker);
    }

    const { passed } = await ctx.browser.checkMatch(task.match);
    results.push({ taskId: task.id, action: decision.action, confidence: decision.confidence, passed });
  }

  console.log("Custom scenario results:", JSON.stringify(results, null, 2));
}
