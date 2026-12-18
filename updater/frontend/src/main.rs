mod app;
mod components;
mod usage;

use app::App;

fn main() {
    console_error_panic_hook::set_once();
    usage::install();
    leptos::mount::mount_to_body(App);
}
