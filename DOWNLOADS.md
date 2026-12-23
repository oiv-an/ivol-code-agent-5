# Download IVOL Code Agent 5

**[VS Code release 5.17.168](https://github.com/oiv-an/ivol-code-agent-5/releases/tag/v5.17.168)** is the latest VS Code release (VSIX and [SHA256SUMS.txt](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.168/SHA256SUMS.txt)): reading several large PNG images at once no longer makes the request too big to send, because heavy PNGs are sent as JPEG at the same resolution. It also includes 5.17.167: rewinding and retrying the CURRENT_TASK.md update no longer grows the request, and context compression no longer sends old plain-text reasoning, so it fits the same context window as ordinary requests. It also includes 5.17.166: editing an earlier message with checkpoint restore now sends the edited text. Reload the VS Code window to activate the update.

**[Release 5.17.165](https://github.com/oiv-an/ivol-code-agent-5/releases/tag/v5.17.165)** is the latest release for all nine JetBrains targets, with the VSIX, nine JetBrains ZIPs and [SHA256SUMS.txt](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/SHA256SUMS.txt). The "Ultra" reasoning level is no longer offered; "Max" is the strongest level and falls back to the strongest level a model supports. A previously saved Ultra is used as Max. Verification: 316 related tests passed, along with both type checks. Reload the VS Code window to activate the update.

The JetBrains packages include every change since 5.17.136; see [CHANGELOG.md](CHANGELOG.md).

## Choose your IDE version

Find the IDE version and build number in **Help → About**. Plugin versions (**5.17.168** for VS Code, **5.17.165** for JetBrains) are independent of IDE versions. SDK verification below means automated checks, not an interactive installation test.

| IDE                  | SDK used for compilation     | Declared compatibility                                       | Download                                                                                                                                       |
| -------------------- | ---------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| VS Code              | VSIX package                 | See the VS Code engine requirement in the extension manifest | [VSIX](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.168/ivol-code-agent-5-5.17.168.vsix)                                |
| PhpStorm 2026.2      | 2026.2.3, PS-262.10968.76    | 262–262.\*                                                   | [PhpStorm ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-phpstorm.zip)                |
| IntelliJ IDEA 2026.2 | 2026.2.2, IU-262.10315.125   | 262–262.\*                                                   | [IDEA 2026.2 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-intellij-idea.zip)        |
| IntelliJ IDEA 2025.3 | 2025.3.6.1, IU-253.33813.55  | 253.33813.55–253.\*                                          | [IDEA 2025.3 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-intellij-idea-2025.3.zip) |
| PyCharm 2025.1       | 2025.1.1.1, PY-251.25410.159 | 251.25410.159–251.\*                                         | [PyCharm 2025.1 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-pycharm-2025.1.zip)    |
| PyCharm 2026.1       | 2026.1, PY-261.22158.340     | 261.22158.340–261.\*                                         | [PyCharm 2026.1 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-pycharm-2026.1.zip)    |
| PyCharm 2026.2       | 2026.2.3, PY-262.10968.92    | 262.10968.92–262.\*                                          | [PyCharm 2026.2 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-pycharm-2026.2.zip)    |
| WebStorm 2024.3      | 2024.3.5, WS-243.26053.12    | 243.26053.12–243.\*                                          | [WebStorm 2024.3 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-webstorm-2024.3.zip)  |
| WebStorm 2026.1      | 2026.1.5, WS-261.27258.45    | 261.27258.45–261.\*                                          | [WebStorm 2026.1 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-webstorm-2026.1.zip)  |
| WebStorm 2026.2      | 2026.2.3, WS-262.10968.77    | 262.10968.77–262.\*                                          | [WebStorm 2026.2 ZIP](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-webstorm-2026.2.zip)  |

**IDEA 2025.3 needs the filename containing `intellij-idea-2025.3`.** The `intellij-idea.zip` package is for IDEA 2026.2. Likewise, choose the exact PyCharm or WebStorm generation; editing the ZIP compatibility range does not make it compatible. Other major IDE generations are not claimed. The broader declared PS/IU 262 range is not a claim that every patch has been tested.

## Installation

**VS Code:** use [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=ivol.ivol-code-agent-5), [Open VSX](https://open-vsx.org/extension/ivol/ivol-code-agent-5), or **Extensions → … → Install from VSIX…** and select the downloaded VSIX.

**PhpStorm / IntelliJ IDEA / PyCharm / WebStorm:** open **Settings → Plugins → gear icon → Install Plugin from Disk** and select the downloaded ZIP **without extracting it**.

Finish active work before restarting an IDE. Update over the existing IVOL installation: deleting history or settings is unnecessary. Do not enable official Kilo Code and IVOL Code simultaneously in the same IDE. JetBrains plugin identity `pro.ivol.kilocode5.jetbrains`, internal extension identity `Kilo Code.kilo-code` and the existing `.kilocode/globalStorage` / `.kilocode/workspaceStorage` locations are preserved.

In GitHub Assets, choose an installer rather than **Source code (zip)** / **Source code (tar.gz)**. Those two generated archives are source snapshots, not installable plugins. Developers can build from the source tag; see the [JetBrains build guide](jetbrains/README.md) and the target-specific guides it links to. Generated resources must be prepared from the same source version before packaging.

## Requirements

- JetBrains requires an installed **Node.js 20.6.0 or newer**, available to the IDE. Node.js is not included in the ZIPs. A current supported Node.js runtime is recommended; the declared minimum does not establish that every runtime/dependency combination has been tested.
- Use the IDE's standard JetBrains Runtime with JCEF and enable its bundled Terminal plugin.
- PhpStorm, IDEA, PyCharm and WebStorm **2026.2** packages use Java 25 bytecode. IDEA 2025.3, PyCharm 2025.1/2026.1 and WebStorm 2024.3/2026.1 packages use Java 21 bytecode.
- Native dependencies are included for Windows x64, Linux x64, macOS Intel and Apple Silicon. Windows ARM64 and Linux ARM64 are not claimed. Included files do not prove interactive execution on every OS.

## Verification of release 5.17.165

- Source revision: [c88f3e7c3](https://github.com/oiv-an/ivol-code-agent-5/commit/c88f3e7c3681bdf9c3d912c8c51cdf1840c1da50). The VSIX is the artifact accepted by Visual Studio Marketplace and Open VSX.
- All nine JetBrains variants were compiled and packaged against the SDKs above. ZIP integrity, plugin ID/version 5.17.165, compatibility ranges, Java bytecode (21 or 25) and the presence of the current shared extension were checked for each archive.
- Kotlin tests and Plugin Verifier were not re-run for this release; the last full run was 5.17.136 (206 tests per target, zero failures).
- All eleven release assets were downloaded back from GitHub and matched SHA256SUMS.txt.
- No JetBrains IDE was installed, launched, stopped or restarted during this release. Interactive installation, JCEF, terminal operations and real project work remain separate checks.

Compare downloads with [SHA256SUMS.txt](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/SHA256SUMS.txt) before installation.
