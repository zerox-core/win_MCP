# Upload planning extension

Set `WINMCP_TRANSFER_PLAN=1` in the server environment before starting a build containing this extension. It is off by default. Remove the variable and restart to disable it.

The owner can call `ext_transfer_plan_check` with `{"bytes":1048576}`. In compact mode use `discover_tools` and `invoke_tool`. The result includes the size check, configured chunk size, number of data chunks, session lifetime in milliseconds and configured upload rate per minute.

The check does not read files, reserve capacity, start uploads or change limits. The chunk count excludes setup and completion requests.
