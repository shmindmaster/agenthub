# Data analysis and charts with E2B

Use the E2B Code Interpreter for supported analysis, computations and visualizations. Supply synthetic or public input under the personal sandbox policy in `agenthub-private/guidance/operations.md`. The script needs `E2B_API_KEY` in its process environment, resolved from the correct workspace through the authorized unattended secret mechanism. It installs a pinned `@e2b/code-interpreter` SDK into the AgentHub runtime cache on first use.

```powershell
node packages/product/scripts/e2b-analysis.mjs --owner my-project --script analysis.py --input sample.csv=/home/user/sample.csv --output analysis-output
```

Repeat `--script` to run files in order in the same context. Standard output and errors stream as the code runs. `results.json` includes each execution's text, structured chart data and errors. Each returned PNG is saved alongside it. A code error returns a nonzero exit code and stops subsequent scripts. The sandbox is terminated after results are written. Save and inspect the outputs before relying on them.

`--language` selects the context language, defaulting to `python`. E2B documents Python, JavaScript, TypeScript, R, Java and Bash. `--template` selects an interpreter-compatible custom template, and `--minutes` controls sandbox lifetime. For additional libraries, extend `code-interpreter-v1` as described in the template documentation. Preinstalled libraries can change, so inspect the provider's requirements before assuming a particular version.

Matplotlib results include PNG data and, for supported line, bar, scatter, pie and box plots, structured chart data for rendering with an interactive chart library. For a standalone interactive export, write the file in the sandbox and pass `--get /home/user/chart.html=chart.html`. The destination is relative to the output directory. Repeat `--get` for additional files.

Sources: [Streaming](https://docs.e2b.dev/code-interpreting/streaming), [contexts](https://docs.e2b.dev/code-interpreting/contexts), [languages](https://docs.e2b.dev/code-interpreting/supported-languages), [custom template](https://docs.e2b.dev/code-interpreting/customize-template), [libraries](https://docs.e2b.dev/code-interpreting/analyze-data-with-ai/pre-installed-libraries), [static charts](https://docs.e2b.dev/code-interpreting/create-charts-visualizations/static-charts), [interactive charts](https://docs.e2b.dev/code-interpreting/create-charts-visualizations/interactive-charts).
