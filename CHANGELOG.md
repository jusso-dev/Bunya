# Changelog

All notable changes to this project will be documented in this file. The format
is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this
project follows [Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

### Exports checked with the real toolchains

Generated code is now run through `terraform validate`, `bicep build`, `bash -n`
and the Az PowerShell modules in CI (`pnpm iac:verify`). The first run found
exports that looked complete but could not be deployed:

- **Application Gateway** was an empty shell in every format. It now exports with
  its public IP, a WAF policy in Prevention mode, a dedicated subnet, a health
  probe, the app joined by a network edge as backend, and an HTTPS listener
  (certificate supplied at deployment) with an HTTP redirect.
- **Diagnostic settings** asked for logs on storage accounts and scale sets,
  which have none, and failed the deployment. Storage logs now attach to the
  blob service, and scale sets send metrics.
- **Monitor alerts** were written with empty or invented criteria, which failed
  the deployment. Each format now names the alert as not exported.
- **PowerShell** used Action Group cmdlets that no longer exist, omitted Front
  Door's location, passed the SSH key as plain text to a secure parameter,
  skipped the web app's runtime stack, and failed under `-WhatIf`.
- **az CLI and PowerShell** scripts silently dropped role grants, diagnostic
  settings, tags, blob containers, subnet delegations and other settings. They
  now apply them, or deploy the included ARM template and say why.
- **Runtime versions** are written the way each host expects (`JAVA|17-java17`,
  `NODE|22-lts` for web apps, `22` for functions). A version left over from
  another runtime, such as Python "22-lts", is refused with a suggestion, and
  choosing a runtime in the inspector sets a matching version.
- Free Log Analytics workspaces and legacy BlobStorage accounts, which Azure no
  longer creates, are refused. Storage exports a TLS 1.2 minimum. Container
  Registry names drop characters Azure does not allow. Terraform uses the
  storage `public_network_access` attribute (AzureRM 5.5 or later).
- Two resources Azure would treat as one (same type and name) are refused, and
  long storage and Key Vault names that differ only at the end stay distinct.
- Implicit subnets use every address range of the VNet, share a small one, and
  take a name no other subnet has.
- The az CLI scripts pass passwords and certificates to `az` on stdin instead of
  as arguments, which other processes can read.

### ARM import

- Lists of prefixes and ports are read in full. Only the first entry was kept,
  so a rule open to the internet through a later entry was not reported.
- `TCP` and other spellings no longer become "any protocol", rules declared as
  child resources are read, and a rule Bunya cannot represent is left out with a
  note instead of being widened. The NSG lists such rules in `omittedRules`,
  which keeps deployment exports blocked.
- A Private Endpoint to an Azure SQL server connects to that server's database.
  An endpoint with no service in the diagram is no longer exported with an empty
  target.
- A storage account or Key Vault keeps its imported name only when Azure would
  accept it, not when it is an unresolved parameter.

### Development

- pnpm is pinned once, in `package.json`, so a newer global pnpm no longer fails
  on install.

### Robustness audit: imports, inputs, toasts and saved work

- A single invalid value (a 300-character name, a negative plan capacity) no
  longer wipes the diagram on reload. Bunya only saves diagrams that load
  again, keeps the previous good copy as a backup, restores it if the latest
  copy cannot load, and says so.
- Every field has a sensible limit: diagram and node names 80 characters,
  resource names their Azure maximum (storage and Key Vault 24, web and
  function apps 60, resource groups 90, and so on, with a counter), rule text
  500, property text 4,096. Number fields accept only whole numbers inside
  their range and correct themselves on leaving the field.
- Long names are truncated in the header and container labels; downloads use a
  safe file name of at most 80 characters.
- Toasts stay small and in the corner: at most three, each capped in height,
  and repeated actions replace their toast. A large import shows one short
  toast; the notes open in a scrollable Import notes dialog that is also
  available from the toolbar.
- Generation errors are a readable list, separated into what Azure would
  reject and what Bunya cannot export yet ("these can still run in Azure"),
  instead of one red block or raw schema JSON.
- ARM import no longer blocks real portal exports for Bunya's own reasons: NSG
  rules are read (an NSG without rules exports), `Microsoft.Web/sites/functions`
  are no longer turned into extra Function Apps, every VNet address range and
  subnet `addressPrefixes` are read, a stopped plan's capacity 0 imports as 1,
  role assignments scoped to an app no longer form a cycle, characters Azure
  allows but exports cannot write (such as & and !) are replaced with a note,
  and email addresses keep apostrophes. Implicit wiring never attaches a
  Function App to a private storage account or a Private Endpoint to a
  delegated subnet.
- `BUNYA.NET.013` now covers only what Azure itself rejects; new
  `BUNYA.EXP.001` warns about designs that run in Azure but Bunya cannot export
  yet (Windows apps, registry-credential pulls, older runtimes, private
  networking outside the diagram).
- Output starts collapsed below 1440px so the canvas has room; the collapsed
  panel toggles meet WCAG AA contrast.

### Image export and toast notifications

- The canvas has **Image: JPEG / PNG** buttons that download the whole
  diagram (not just the visible area) at 2x resolution, in the current light
  or dark theme, without the minimap or zoom controls. Nothing is uploaded.
- Notifications use themed Sonner toasts that follow the system light or dark
  mode: share, export, import (import notes stay open until dismissed),
  copy, download and connection errors. Form validation messages stay inline.
- Creating a new diagram shows an Undo action in its toast.
- Fixed: Bunya files saved from an ARM import before the Storage Account
  network setting existed opened with every storage endpoint closed, which
  blocked Terraform and the other exports for Function Apps. Imported accounts
  now keep Azure's default open endpoint. The export error now says Bunya
  cannot generate code until the listed items are fixed, not that the design
  cannot be deployed.

### App Service plans, container images and import links

- App Service Plans support B3, S2, S3, P1v2–P3v2, P0v3, P3v3, Elastic
  Premium EP1–EP3, Consumption (Y1) and Flex Consumption (FC1), and capacity 0
  for the serverless plans. Imports keep these SKUs instead of falling back to B1.
- Web and Function Apps have a container image setting. ARM import reads
  `DOCKER|<image>` and Flex `functionAppConfig` (runtime, memory, maximum
  instances), and keeps Windows plans as Windows.
- ARM import draws app to subnet (VNet integration), App Insights to its Log
  Analytics workspace, app to App Insights, and an identity edge from an app to
  the registry it pulls from with its managed identity, so exports grant AcrPull.
- `BUNYA.NET.013` also blocks web apps on Functions-only plans, Linux sites on
  Windows plans, more than one app on a Flex plan, container images on
  Consumption and Flex plans, VNet integration on Consumption, dedicated plans
  with 0 instances, and VNet integration subnets that need two delegations or
  also host other resources.
- Terraform, Bicep and ARM export Flex Consumption (`functionAppConfig`, a
  deployment blob container, `azurerm_function_app_flex_consumption`), Linux
  Consumption and Elastic Premium (content share settings), container images
  with managed-identity pulls, VNet integration with the right subnet
  delegation, and the App Insights connection string. Identity edges to a
  registry or storage account generate AcrPull or Storage Blob Data
  Contributor. The Terraform provider constraint is now `~> 4.35`.
- Deployment checks also run on the graph exporters emit, so an app without
  a plan is never put on a Flex, Consumption, Elastic Premium or Windows plan.
  They block a registry image with no managed-identity pull, a Flex app
  without a drawn storage account, and Flex runtime versions Azure does not
  run. A user-assigned pull identity is granted AcrPull before the app starts.
- ARM no longer grants a stray Reader role when an app carries a
  user-assigned identity.
- ARM import keeps a user-assigned registry pull identity (matched through the
  app's attached identities, warning when it is missing), links App Insights
  regardless of expression spacing, and warns that in-process .NET Function
  Apps are exported on the isolated model. New
  `BUNYA.COST.PLAN-LINUX-CONSUMPTION-RETIRING` warns that Linux Consumption
  retires on 30 September 2028.
- Storage Accounts have separate settings for anonymous blob access and the
  public network endpoint, which one flag used to control. Saved diagrams keep
  their meaning. Function Apps must be able to reach their storage: either its
  public endpoint is open, or the app is VNet-integrated into a VNet with
  the Private Endpoints its plan needs (blob for Flex; blob and table, plus
  file for Elastic Premium). Secured Elastic Premium storage gets a
  pre-created content share and `vnetContentShareEnabled`
  (`WEBSITE_CONTENTOVERVNET` in Terraform). Each of those endpoints needs its
  `privatelink` DNS zone linked to the app's VNet, unless the VNet uses custom
  DNS servers. Terraform and Bicep now emit Private Endpoint DNS zone groups
  and zone-to-VNet links (ARM already did), and all three emit VNet custom DNS
  servers, which ARM import now reads back; the shell exports deploy the ARM
  template when either is drawn. ARM Private Endpoints, DNS zone groups and
  VNet links declare their dependencies, and Function Apps on private storage
  wait for its endpoints. Every exporter picks a Private Endpoint's target
  service by type, so a DNS zone edge drawn first is never used as the target.
  Re-importing Bunya's own ARM export round-trips: endpoint group IDs are read,
  role assignment dependencies no longer form a cycle, imported AcrPull, Key
  Vault Secrets User and Storage Blob Data Contributor assignments become the
  identity edges exporters grant them from (so they are not granted twice),
  and the location parameter is resolved. ARM never emits the same role
  assignment twice. Imported Storage Account and Key Vault names are kept
  exactly (no second uniqueness suffix) until the resource is renamed, so a
  re-exported template updates the same accounts; the import notes say to
  rename them to deploy a separate copy.
- Function Apps on private storage wait for its Private Endpoints and DNS zone
  groups, and for the DNS zone links to their VNet, in ARM, Bicep and
  Terraform.
- Flex runtime versions are exported in the form Azure expects (`22-lts` as
  `22`, .NET `8` as `8.0`). Imports only match a pull identity that the
  reference names as a whole word (`id-pull` never matches `id-pull-external`). A warning rule explains first pulls with a system-assigned
  identity.
- The az CLI and PowerShell exports deploy the included ARM template in one
  step for these hosting models, because the CLIs create them in several
  separately-failing (some preview-only) steps.
- Exports set plan instance counts, and PowerShell maps SKUs to the tier and
  worker size `New-AzAppServicePlan` expects.
- App Service prices are current Linux pay-as-you-go rates for Australia East
  (B1 is now US$13.87 a month, not US$54.75) and cover every supported SKU.
  Function Apps are priced by their plan. The nightly sync reports price drift
  against the Azure Retail Prices API.

### ARM import fixes and deployability checks

- ARM import nests web apps in their App Service Plan when the export
  references plans through `parameters(...)`, maps Container Registry, SQL
  Database and Cosmos DB settings, and renames resources whose names exporters
  cannot emit (for example action groups with spaces).
- Import notes list one per line and include the unsupported value.
- Deployment exports no longer fail on catalogue display names such as
  "Web App (App Service)".
- New `BUNYA.NET.013` error, also enforced by deployment exporters: subnets
  must belong to a Virtual Network, subnet prefixes must fit the VNet and not
  overlap, containers accept only valid children, and VM Scale Sets must join
  a subnet.
- Bicep, ARM, PowerShell and Azure CLI exports reference a subnet's containing
  VNet instead of `main-vnet` when the subnet has no `depends_on` edge.
- Implicit Private Endpoint subnets and subnets dropped into a VNet pick a free
  prefix inside the VNet address space. The three-tier template no longer ships
  overlapping subnets.
- Dark mode toolbar buttons keep readable contrast on hover.

### GitHub Pages deployment

- A Pages workflow builds and deploys the site on every push to `main`. The
  committed `docs/` build is gone, and the nightly sync now only checks that the
  Pages build passes before offering icon updates.
- CI no longer runs Playwright e2e tests; run `pnpm e2e` locally.

### Compliance alignment, Azure Policy export and nightly upstream sync

- Tagged 44 rules with CIS Microsoft Azure Foundations v3.0.0 control IDs
  (`cis-azure-v3.0.0:<control>`) through Microsoft's Azure Policy
  regulatory-compliance initiative. No CIS text is shipped, and the validation
  panel shows "Aligned", never "compliant" (#5).
- Added an **Azure Policy** output tab and MCP export target: an audit-only
  initiative of the built-in policies matching the diagram's rules, with Bicep
  and az CLI assignment to the deployed resource groups (#8). The generated
  README links to it.
- Recorded permanent scope decisions for PCI DSS (#6), HITRUST CSF (#7),
  runtime drift detection (#8) and AWS/GCP (#10) in `BACKLOG.md`, `SOURCES.md`,
  `GAPS.md` and the README.
- Replaced hand-drawn or borrowed icons for AKS, VMSS, Private DNS Zone, Monitor
  Alert Rule, Action Group and Role Assignment with official Azure icons, and
  recorded every icon in `lib/catalogue/icon-manifest.json`.
- Added `pnpm compliance:sync`, `pnpm icons:sync` and `pnpm upstream:check`, and
  a nightly workflow that opens one pull request for mechanical updates and keeps
  one report issue for changes that need review.
- Added a CI workflow for lint, typecheck, unit tests, rules verification,
  build and Playwright e2e.
- Added `BUNYA.COMP.RUNTIME-EOL`, which warns when an App Service or Function App
  runtime is past, or within 90 days of, the end of Azure support. New App
  Service and Function App nodes now default to Node 22 (Node 20 support ended
  on 30 April 2026).
- Fixed Azure Policy citations that named renamed, deprecated or non-existent
  built-ins, and updated the NSG flow-log rule for the move to virtual network
  flow logs.
- Validation findings now link to their source.
- ARM import keeps the Linux runtime and version from `siteConfig.linuxFxVersion`
  instead of replacing it with Bunya defaults.
- Added `THIRD_PARTY_NOTICES.md` for the Azure Policy metadata and Azure icons.
- Fixed coverage framework counting that matched any `waf` or `e8` substring.

### First cut

- Scaffolded Next.js 16 (App Router, Turbopack, Tailwind v4) project.
- Defined versioned `GraphDocument`, `GraphNode`, `GraphEdge` Zod schemas.
- Implemented Zustand store with add/remove/select/undo/redo and history.
- Locked first-cut catalogue to five services and wrote a deterministic
  Terraform generator with snapshot coverage.

### End-to-end build

- Expanded the catalogue to all 20 services with per-service Zod schemas and
  edge-kind inference.
- Added implicit resource expansion for App Service Plans, Storage Accounts,
  Private Endpoint subnets, and Application Insights workspaces.
- Added generators for Bicep, ARM JSON, az CLI bash, PowerShell, Mermaid and
  auto-generated README, each with snapshot tests covering every service.
- Implemented validation runner with 11 rules covering Essential Eight, ISM,
  generic graph hygiene, naming, and cost.
- Built drag-and-drop palette, React Flow canvas with typed edges, edge-kind
  picker, properties panel auto-generated from Zod, validation panel with
  click-through and auto-fix, and seven-tab output viewer with copy/download
  per file and a download-all zip.
- Added gzip+base64url share URLs, localStorage persistence, and three starter
  templates (static + API, three-tier private, event-driven Functions).

### Visual + connection hardening

- Built 20 hand-drawn SVG service icons and rendered them on both the palette
  cards and the custom React Flow canvas nodes, colour-coded per category.
- Added click-to-add as a drag-and-drop alternative on the palette.
- Replaced default React Flow nodes with a custom `ServiceNode` showing the
  icon, friendly name and resource name with category-coloured handles.
- Hardened connection creation: React Flow `isValidConnection` rejects
  self-loops, duplicate edges, unknown target types and would-be cycles, and
  the canvas surfaces a dismissable toast explaining the rejection.
- Added six new validation rules: `PE-PUBLIC`, `PE-INGRESS`, `PE-SUBNET-POLICY`,
  `PE-EDGE-KIND`, `NET-INGRESS-PUBLIC`, `IDENT-SOURCE`, each with autofixes
  where mechanical, covering the most common ways a Private Endpoint plan can
  be silently broken at deploy time.
