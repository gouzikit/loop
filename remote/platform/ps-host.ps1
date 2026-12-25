# Long-lived PowerShell for ps-host.js: one request per stdin line, one reply per stdout line.
# Starting powershell.exe costs ~2s; the ACL / token scripts themselves take a few ms. Each request runs
# the same .ps1 file with the same arguments as `powershell -File`, so every check in those scripts is unchanged.
# Request : script, input, arg1, arg2... each as '=' + base64(UTF-8), separated by one space
# Reply   : "@@PSHOST " + code, out, err in the same form
# No cmdlets from Utility / Management here or on the hot paths of the two scripts (JSON, New-Object, Get-Item...):
# the first one makes PowerShell search and load a module, about 1s on every process start.
$ErrorActionPreference = 'Continue'
$utf8 = [Text.UTF8Encoding]::new($false)
$realIn = [Console]::In
$realOut = [Console]::Out
$realErr = [Console]::Error
$realOut.WriteLine('@@PSHOST ready')
while ($null -ne ($line = $realIn.ReadLine())) {
    $code = 0
    $o = [IO.StringWriter]::new()
    $e = [IO.StringWriter]::new()
    $res = $null
    try {
        $part = @(foreach ($x in $line.Split(' ')) { $utf8.GetString([Convert]::FromBase64String($x.Substring(1))) })
        # '-Name' tokens are switches (as on a -File command line); everything else is positional.
        $pos = [Collections.ArrayList]::new()
        $named = @{}
        for ($i = 2; $i -lt $part.Count; $i++) {
            $a = $part[$i]
            if ($a -match '^-[A-Za-z]+$') { $named[$a.Substring(1)] = $true } else { $null = $pos.Add($a) }
        }
        [Console]::SetIn([IO.StringReader]::new($part[1]))
        [Console]::SetOut($o)
        [Console]::SetError($e)
        $global:LASTEXITCODE = 0
        $res = & $part[0] @pos @named
        if ($global:LASTEXITCODE) { $code = [int]$global:LASTEXITCODE }
    } catch {
        $e.WriteLine($_.Exception.Message)
        $code = 1
    } finally {
        [Console]::SetIn($realIn)
        [Console]::SetOut($realOut)
        [Console]::SetError($realErr)
    }
    $text = $o.ToString()
    if ($null -ne $res) { $text += ((@($res) | ForEach-Object { [string]$_ }) -join "`n") }
    $reply = foreach ($x in @([string]$code, $text, $e.ToString())) { '=' + [Convert]::ToBase64String($utf8.GetBytes($x)) }
    $realOut.WriteLine('@@PSHOST ' + ($reply -join ' '))
}
