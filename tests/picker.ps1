param([int]$AppProcessId, [string]$VideoFile)
$ErrorActionPreference = 'Stop'
# The picker can be an owned child or a top-level window. All matches must
# belong to our own new test process, including both native controls.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StreamDeskTestPicker {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SendMessage(IntPtr h, int message, IntPtr w, string text);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr h, int message, IntPtr w, IntPtr l);
    public static void Choose(int edit, int button, string value) {
        if (edit==0 || button==0) throw new Exception("Missing file picker handle");
        if (SendMessage((IntPtr)edit, 0x000C, IntPtr.Zero, value)==IntPtr.Zero)
            throw new Exception("Failed to enter the test path");
        if (!PostMessage((IntPtr)button, 0x00F5, IntPtr.Zero, IntPtr.Zero))
            throw new Exception("Could not confirm the picker");
    }
}
'@
$ui = [System.Windows.Automation.AutomationElement]
$child = [System.Windows.Automation.TreeScope]::Children
$tree = [System.Windows.Automation.TreeScope]::Descendants
$owner = New-Object System.Windows.Automation.PropertyCondition($ui::ProcessIdProperty, $AppProcessId)
$dialog = New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, '#32770')
$filter = New-Object System.Windows.Automation.AndCondition($owner,$dialog)
$editType = New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, 'Edit')
$editId = New-Object System.Windows.Automation.PropertyCondition($ui::AutomationIdProperty, '1148')
$edit = New-Object System.Windows.Automation.AndCondition($owner,$editType,$editId)
$okId = New-Object System.Windows.Automation.PropertyCondition($ui::AutomationIdProperty, '1')
$button = New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, 'Button')
$okButton = New-Object System.Windows.Automation.AndCondition($owner,$button,$okId)
$deadline = [datetime]::Now.AddSeconds(10)
while([datetime]::Now -lt $deadline){
    $window = $ui::RootElement.FindFirst($child, $filter)
    if ($null -eq $window) {
        foreach ($item in $ui::RootElement.FindAll($child,$owner)) {
            $window = $item.FindFirst($tree,$filter)
            if ($null -ne $window) { break }
        }
    }
    if ($null -ne $window) {
        $filename = $window.FindFirst($tree,$edit)
        $ok = $window.FindFirst($tree,$okButton)
        if($null -ne $filename -and $null -ne $ok){
            [StreamDeskTestPicker]::Choose($filename.Current.NativeWindowHandle,$ok.Current.NativeWindowHandle,$VideoFile)
            exit 0
        }
    }
    Start-Sleep -Milliseconds 100
}
throw 'The test file picker could not be located.'
