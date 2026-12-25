# Checks generated PowerShell against the installed Az modules: every script
# parses, and every Az cmdlet it calls exists, takes the parameters given
# (including splatted ones), accepts their literal values, and has a parameter
# set they satisfy. Nothing is run and no Azure session is needed.
# Usage: pwsh -NoProfile -File check-cmdlets.ps1 <folder of generated scripts>
param([Parameter(Mandatory)] [string]$Root)

$ErrorActionPreference = 'Stop'
# GitHub runners keep Az outside the default module path.
$hosted = Get-ChildItem /usr/share -Directory -Filter 'az_*' -ErrorAction SilentlyContinue | ForEach-Object FullName
$env:PSModulePath = (@($hosted) + $env:PSModulePath | Where-Object { $_ }) -join [IO.Path]::PathSeparator
# The modules the generated scripts name in their .NOTES. Az.Accounts goes first:
# the others are built against it, and auto-loading them one by one can fail.
$modules = 'Az.Accounts', 'Az.Resources', 'Az.Websites', 'Az.Storage', 'Az.KeyVault', 'Az.Sql', 'Az.CosmosDB', 'Az.Network',
    'Az.OperationalInsights', 'Az.ApplicationInsights', 'Az.ApiManagement', 'Az.ContainerRegistry', 'Az.ManagedServiceIdentity',
    'Az.Monitor', 'Az.Cdn', 'Az.PrivateDns'
foreach ($module in $modules) {
    $newest = Get-Module -ListAvailable $module | Sort-Object Version -Descending | Select-Object -First 1
    if (-not $newest) { Write-Output "SKIP: $module is not installed."; exit 3 }
    Import-Module $newest.Path -WarningAction SilentlyContinue
}

$problems = [ordered]@{}
function Add-Problem([string]$Message, [string]$Case) { if (-not $problems.Contains($Message)) { $problems[$Message] = $Case } }

$scripts = Get-ChildItem $Root -Recurse -Filter *.ps1
foreach ($file in $scripts) {
    $case = $file.Directory.Name
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    foreach ($parseError in $errors) { Add-Problem "does not parse: $($parseError.Message)" $case }

    $splats = @{}
    foreach ($assignment in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)) {
        $table = $assignment.Right.Find({ $args[0] -is [System.Management.Automation.Language.HashtableAst] }, $false)
        if ($table) { $splats[$assignment.Left.Extent.Text.TrimStart('$')] = $table }
    }

    foreach ($call in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.CommandAst] }, $true)) {
        $name = $call.GetCommandName()
        if ($name -notmatch '^\w+-Az') { continue }
        $command = Get-Command $name -ErrorAction SilentlyContinue
        if (-not $command) { Add-Problem "$name does not exist" $case; continue }

        $given = [ordered]@{}
        $elements = @($call.CommandElements)
        for ($i = 0; $i -lt $elements.Count; $i++) {
            $element = $elements[$i]
            if ($element -is [System.Management.Automation.Language.CommandParameterAst]) {
                # The value is attached (-Name:value) or the next element.
                $value = if ($element.Argument) { $element.Argument } elseif ($i + 1 -lt $elements.Count) { $elements[$i + 1] }
                $given[$element.ParameterName] = if ($value -is [System.Management.Automation.Language.StringConstantExpressionAst]) { "'$($value.Value)'" } else { '' }
            }
            if ($element -is [System.Management.Automation.Language.VariableExpressionAst] -and $element.Splatted) {
                foreach ($pair in $splats[$element.VariablePath.UserPath].KeyValuePairs) { $given[$pair.Item1.Value] = $pair.Item2.Extent.Text }
            }
        }

        $names = @()
        foreach ($key in $given.Keys) {
            $parameter = $command.Parameters.Values | Where-Object { $_.Name -eq $key -or $_.Aliases -contains $key } | Select-Object -First 1
            if (-not $parameter) {
                # Template parameters become dynamic parameters of the deployment cmdlet.
                if ($name -ne 'New-AzResourceGroupDeployment') { Add-Problem "$name has no parameter -$key" $case }
                continue
            }
            $names += $parameter.Name
            if ($given[$key] -match "^'(.*)'$") {
                $value = $Matches[1]
                $set = $parameter.Attributes | Where-Object { $_ -is [ValidateSet] }
                if ($set -and $set.ValidValues -notcontains $value) { Add-Problem "$name -$key does not accept '$value'" $case }
                if ($parameter.ParameterType.IsEnum -and [enum]::GetNames($parameter.ParameterType) -notcontains $value) { Add-Problem "$name -$key does not accept '$value'" $case }
            }
        }

        $piped = $call.Parent.PipelineElements.Count -gt 1 -and $call.Parent.PipelineElements[0] -ne $call
        $fits = $command.ParameterSets | Where-Object {
            $available = $_.Parameters.Name
            $missing = $_.Parameters | Where-Object { $_.IsMandatory -and $names -notcontains $_.Name -and -not ($piped -and $_.ValueFromPipeline) }
            $extra = $names | Where-Object { $available -notcontains $_ }
            -not $missing -and -not $extra
        }
        if (-not $fits) { Add-Problem "$name has no parameter set for: $($names -join ', ')" $case }
    }
}

foreach ($message in $problems.Keys) { Write-Output "$message (first seen in $($problems[$message]))" }
if ($problems.Count -gt 0) { exit 1 }
Write-Output "$(@($scripts).Count) scripts checked"
