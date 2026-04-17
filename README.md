# IbomAutomated

A modified version of [InteractiveHtmlBom](https://github.com/openscopeproject/InteractiveHtmlBom) for KiCad that extends the original plugin with automated assembly documentation generation.

## What's new

- **Automatic instructivo generation** — generates a step-by-step assembly guide directly from the PCB data, no manual work needed
- **Editable HTML output** — alongside the standard BOM, produces an editable HTML file so you can tweak the generated PDF instructivo without touching the source

## Based on

[InteractiveHtmlBom v2.10.0](https://github.com/openscopeproject/InteractiveHtmlBom) by openscopeproject — MIT License.

## Installation

1. Copy this folder into your KiCad scripting plugins directory:
   - Windows: `C:\Users\<user>\Documents\KiCad\<version>\scripting\plugins\`
2. Open KiCad → PCB Editor → Tools → Scripting Console, then restart
3. The plugin will appear under Tools → External Plugins

## Usage

Run from the PCB Editor like the original plugin. The automated instructivo and editable HTML are generated alongside the standard interactive BOM output.

## License

MIT — see `LICENSE`.
