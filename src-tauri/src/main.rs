// Windows 发布版不弹控制台窗口；其他平台这个属性无效，统一写上省一份 cfg。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    echoteam_client_lib::run()
}
