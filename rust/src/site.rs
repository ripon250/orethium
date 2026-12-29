//! One frontend for the native site and the compatibility node. Only explicitly
//! embedded, reviewed web assets can be served. No filesystem resolution.
fn page(path: &str) -> bool {
    if matches!(
        path,
        "/" | "/agents"
            | "/apps"
            | "/certificates"
            | "/changes"
            | "/checkout"
            | "/commerce"
            | "/community"
            | "/connect"
            | "/contracts"
            | "/decisions"
            | "/developers"
            | "/downloads"
            | "/ecosystem"
            | "/escrows"
            | "/explorer"
            | "/faucet"
            | "/governance"
            | "/handoff"
            | "/invoices"
            | "/keys"
            | "/lab"
            | "/lab/progress"
            | "/launchpad"
            | "/learn"
            | "/liquidity"
            | "/media"
            | "/merchant"
            | "/milestones"
            | "/mining"
            | "/multisig"
            | "/names"
            | "/network"
            | "/nfts"
            | "/notes"
            | "/operations"
            | "/operations/release"
            | "/operations/speed"
            | "/orderbook"
            | "/orders"
            | "/payments"
            | "/payments/batch"
            | "/payments/escrow"
            | "/pools"
            | "/proposals"
            | "/roadmap"
            | "/security"
            | "/security/agility"
            | "/security/safe"
            | "/security/shield"
            | "/security/sign-in"
            | "/sponsors"
            | "/staking"
            | "/streams"
            | "/suite"
            | "/swap"
            | "/tokens"
            | "/tokens/collectibles"
            | "/tokens/controls"
            | "/wallet"
    ) {
        return true;
    }
    let mut segments = path.trim_start_matches('/').split('/');
    if path.starts_with("//")
        || !matches!(
            segments.next(),
            Some("roadmap" | "developers" | "explorer" | "media" | "operations" | "lab" | "tokens")
        )
    {
        return false;
    }
    let tail: Vec<_> = segments.collect();
    !tail.is_empty()
        && tail.len() <= 4
        && tail.iter().all(|v| {
            (1..=160).contains(&v.len())
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
                && !v.contains("..")
        })
}

pub(super) fn asset(url: &str) -> Option<(&'static str, &'static [u8])> {
    if url.len() > 4096
        || url
            .bytes()
            .any(|c| !c.is_ascii_graphic() || matches!(c, b'#' | b'\\'))
    {
        return None;
    }
    let path = url.split_once('?').map_or(url, |(p, _)| p);
    if page(path) {
        return Some((
            "text/html; charset=utf-8",
            include_bytes!("../../web/index.html"),
        ));
    }
    match path {
        "/advanced-guides.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/advanced-guides.js"),
        )),
        "/agility-crypto.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/agility-crypto.js"),
        )),
        "/agility-worker.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/agility-worker.js"),
        )),
        "/agility.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/agility.css"),
        )),
        "/agility.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/agility.js"),
        )),
        "/app.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/app.js"),
        )),
        "/asset-controls.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/asset-controls.css"),
        )),
        "/asset-controls.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/asset-controls.js"),
        )),
        "/assets/gems.png" => Some(("image/png", include_bytes!("../../web/assets/gems.png"))),
        "/assets/horizon.png" => {
            Some(("image/png", include_bytes!("../../web/assets/horizon.png")))
        }
        "/assets/mark.svg" => Some(("image/svg+xml", include_bytes!("../../web/assets/mark.svg"))),
        "/assets/oth.png" => Some(("image/png", include_bytes!("../../web/assets/oth.png"))),
        "/assets/regions.png" => {
            Some(("image/png", include_bytes!("../../web/assets/regions.png")))
        }
        "/assets/studio.png" => Some(("image/png", include_bytes!("../../web/assets/studio.png"))),
        "/aurora.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/aurora.css"),
        )),
        "/commerce.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/commerce.css"),
        )),
        "/commerce.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/commerce.js"),
        )),
        "/community.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/community.css"),
        )),
        "/community.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/community.js"),
        )),
        "/continuity.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/continuity.css"),
        )),
        "/continuity.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/continuity.js"),
        )),
        "/dashboard.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/dashboard.css"),
        )),
        "/design.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/design.css"),
        )),
        "/desk11.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/desk11.js"),
        )),
        "/dom.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/dom.js"),
        )),
        "/downloads.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/downloads.js"),
        )),
        "/education.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/education.js"),
        )),
        "/emissions.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/emissions.css"),
        )),
        "/envelope.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/envelope.js"),
        )),
        "/explorer.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/explorer.css"),
        )),
        "/explorer.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/explorer.js"),
        )),
        "/field-guides.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/field-guides.js"),
        )),
        "/flow.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/flow.css"),
        )),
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
        "/gpu.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/gpu.js"),
        )),
        "/guides.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/guides.js"),
        )),
        "/help.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/help.css"),
        )),
        "/icons.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/icons.js"),
        )),
        "/identity.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/identity.js"),
        )),
        "/insights.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/insights.css"),
        )),
        "/insights.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/insights.js"),
        )),
        "/lab-guides.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/lab-guides.js"),
        )),
        "/landing-network.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/landing-network.css"),
        )),
        "/landing-network.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/landing-network.js"),
        )),
        "/markets.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/markets.js"),
        )),
        "/media.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/media.css"),
        )),
        "/media.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/media.js"),
        )),
        "/mesh.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/mesh.css"),
        )),
        "/mining.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/mining.js"),
        )),
        "/motion.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/motion.css"),
        )),
        "/motion.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/motion.js"),
        )),
        "/operations.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/operations.css"),
        )),
        "/operations.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/operations.js"),
        )),
        "/payments.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/payments.js"),
        )),
        "/phases.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/phases.js"),
        )),
        "/pilot.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/pilot.js"),
        )),
        "/polish.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/polish.css"),
        )),
        "/portable.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/portable.js"),
        )),
        "/proof-format.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/proof-format.js"),
        )),
        "/proof-worker.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/proof-worker.js"),
        )),
        "/protocol-guides.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/protocol-guides.js"),
        )),
        "/publication.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/publication.js"),
        )),
        "/refine.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/refine.css"),
        )),
        "/release11.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/release11.css"),
        )),
        "/results.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/results.js"),
        )),
        "/routing.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/routing.js"),
        )),
        "/safe-crypto.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/safe-crypto.js"),
        )),
        "/safe-intent.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/safe-intent.js"),
        )),
        "/safe-worker.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/safe-worker.js"),
        )),
        "/safe.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/safe.css"),
        )),
        "/safe.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/safe.js"),
        )),
        "/shield.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/shield.css"),
        )),
        "/shield.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/shield.js"),
        )),
        "/sign-worker.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/sign-worker.js"),
        )),
        "/speed.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/speed.css"),
        )),
        "/statements11.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/statements11.js"),
        )),
        "/studio.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/studio.css"),
        )),
        "/studio.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/studio.js"),
        )),
        "/style.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/style.css"),
        )),
        "/suite.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/suite.css"),
        )),
        "/suite.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/suite.js"),
        )),
        "/tiers.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/tiers.js"),
        )),
        "/upgrade-guides.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/upgrade-guides.js"),
        )),
        "/wallet.css" => Some((
            "text/css; charset=utf-8",
            include_bytes!("../../web/wallet.css"),
        )),
        "/wallet.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../web/wallet.js"),
        )),
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_bundle_has_no_file_or_folder_fallback() {
        for p in [
            "/",
            "/developers/api-read",
            "/explorer/account/OTHExample?tab=activity",
            "/app.js?v=11.1",
            "/assets/horizon.png",
            "/security/sign-in",
        ] {
            assert!(asset(p).is_some(), "{p}")
        }
        for p in [
            "/wallet/",
            "/developer",
            "//explorer/0",
            "/assets/../app.js",
            "/assets/%2e%2e/app.js",
            "/explorer/../wallet",
            "/api/state",
            "/downloads/anything",
            "/server.mjs",
            "/wallet/private",
        ] {
            assert!(asset(p).is_none(), "{p}")
        }
    }
}
