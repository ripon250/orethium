//! Every asset is embedded and addressed explicitly. No directory traversal,
//! runtime file lookup, arbitrary web roots or downloaded code.
const CSS: &str = concat!(
    include_str!("../../web/style.css"),
    "\n",
    include_str!("../../web/aurora.css"),
    "\n",
    include_str!("../../web/motion.css"),
    "\n",
    include_str!("../../web/mesh.css"),
    "\n",
    include_str!("../../web/operations.css"),
    "\n",
    include_str!("../../web/community.css"),
    "\n",
    include_str!("../../web/emissions.css"),
    "\n",
    include_str!("../../web/studio.css"),
    "\n",
    include_str!("../../web/agility.css"),
    "\n",
    include_str!("../../web/safe.css"),
    "\n",
    include_str!("../../web/speed.css"),
    "\n",
    include_str!("../../web/design.css"),
    "\n",
    include_str!("../../web/dashboard.css"),
    "\n",
    include_str!("../../web/flow.css"),
    "\n",
    include_str!("../../web/help.css"),
    "\n",
    include_str!("../../web/insights.css"),
    "\n",
    include_str!("../../web/media.css"),
    "\n",
    include_str!("../../web/asset-controls.css"),
    "\n",
    include_str!("../../web/explorer.css"),
    "\n",
    include_str!("../../web/polish.css"),
    "\n",
    include_str!("../../web/refine.css"),
    "\n",
    include_str!("../../web/wallet.css"),
    "\n",
    include_str!("../../web/shield.css"),
    "\n",
    include_str!("../../web/commerce.css"),
    "\n",
    include_str!("../../web/suite.css"),
    "\n",
    include_str!("../../web/release11.css"),
    "\n",
    include_str!("../../web/continuity.css"),
    "\n",
    include_str!("../../web/landing-network.css"),
    "\n",
    include_str!("site.css")
);
pub(super) fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    match path {
        "/" | "/explorer" | "/network" | "/tokens" | "/developers" | "/faucet" | "/apps"
        | "/downloads" | "/operations" | "/nfts" | "/contracts" | "/governance" | "/pools"
        | "/invoices" | "/orders" | "/streams" | "/milestones" | "/escrows" | "/names"
        | "/certificates" | "/changes" => {
            Some(("text/html; charset=utf-8", include_bytes!("site.html")))
        }
        "/native-site.css" => Some(("text/css; charset=utf-8", CSS.as_bytes())),
        "/native-site.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/native-site.js"),
        )),
        "/wallet" | "/mining" | "/staking" => {
            Some(("text/html; charset=utf-8", include_bytes!("portal.html")))
        }
        "/assets/oth.png" => Some(("image/png", include_bytes!("../../web/assets/oth.png"))),
        "/assets/horizon.png" => {
            Some(("image/png", include_bytes!("../../web/assets/horizon.png")))
        }
        "/icons.js" => Some(("text/javascript", include_bytes!("../../web/icons.js"))),
        "/motion.js" => Some(("text/javascript", include_bytes!("../../web/motion.js"))),
        "/dom.js" => Some(("text/javascript", include_bytes!("../../web/dom.js"))),
        "/fonts/plex-400.woff2" => Some((
            "font/woff2",
            include_bytes!("../../web/fonts/plex-400.woff2"),
        )),
        "/fonts/plex-500.woff2" => Some((
            "font/woff2",
            include_bytes!("../../web/fonts/plex-500.woff2"),
        )),
        "/fonts/plex-600.woff2" => Some((
            "font/woff2",
            include_bytes!("../../web/fonts/plex-600.woff2"),
        )),
        "/fonts/plex-700.woff2" => Some((
            "font/woff2",
            include_bytes!("../../web/fonts/plex-700.woff2"),
        )),
        _ => None,
    }
}
