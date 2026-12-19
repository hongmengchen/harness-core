use harness_desktop::manifest::Manifest;
#[test]
fn token_contract() {
    let mut manifest: Manifest =
        serde_json::from_slice(include_bytes!("../../../contracts/fixtures/token-v2.json"))
            .unwrap();
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("argo-token.exe"), b"fixture").unwrap();
    manifest.validate(d.path(), "argo-token").unwrap();
    manifest.entries.cli.as_mut().unwrap().file = "../argo-token.exe".into();
    assert!(manifest.validate(d.path(), "argo-token").is_err());
}
