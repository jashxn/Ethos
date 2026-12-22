local luarmorScriptKey = script_key
if type(luarmorScriptKey) ~= "string" or luarmorScriptKey == "" then
	luarmorScriptKey = getgenv().script_key
end
if type(luarmorScriptKey) == "string" and luarmorScriptKey ~= "" then
	getgenv().__ETHOS_LUARMOR_SCRIPT_KEY = luarmorScriptKey
end

if type(getgenv().ETHOS_API_BASE_URL) ~= "string" or getgenv().ETHOS_API_BASE_URL == "" then
	getgenv().ETHOS_API_BASE_URL = "https://vps-c82a2312.vps.ovh.us"
end

local scripts = {
	[9931749389] = "https://api.luarmor.net/files/v4/loaders/3361a2d402d20d3ec1073a417c214e94.lua", --// DUNGEON QUEST
	[4127666953] = "https://api.luarmor.net/files/v4/loaders/6af52bf3233418ee6ae05045ca962b1f.lua", --// DEMON HUNTER
}

local GameId = game.GameId

if scripts[GameId] then
	local script = game:HttpGet(scripts[GameId])
	if script then
		loadstring(script)()
		return
	end
end
