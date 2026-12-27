// What scripts/pre-push.mjs runs.
const lanes = [
    [
        { name: "tests", run: "pnpm test" },
        { name: "lint", run: "pnpm lint" },
        { name: "format", run: "pnpm fmt:check" },
    ],
];

export default { lanes };
