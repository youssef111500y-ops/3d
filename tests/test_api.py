import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import dicom_api  # noqa: E402

pytestmark = pytest.mark.skipif(not (ROOT / "data/dicom/008").is_dir(), reason="dataset 008 not present")
client = TestClient(dicom_api.app)


def test_health():
    assert client.get("/health").json()["status"] == "ok"


def test_full_flow():
    r = client.post("/inspect-local/008")
    assert r.status_code == 200
    s = r.json()
    tok = s["token"]
    assert s["dimensions"] == [512, 512, 311] and len(s["annotations"]) == 2
    png = client.get(f"/slice/{tok}", params={"plane": "coronal", "index": 221})
    assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
    assert client.get(f"/slice/{tok}", params={"plane": "axial", "index": 9999}).status_code == 400
    p = client.get(f"/probe/{tok}", params={"x": 312, "y": 221, "z": 200}).json()
    assert p["intensity"] > 500 and p["looks_like_contrast_lumen"]
    info = client.get(f"/reference/008/info", params={"token": tok}).json()
    seed = info["references"][0]["centroid_index_xyz"]
    assert client.post("/segment", json={"token": tok, "seed": [200, 150, 250]}).status_code == 400
    seg = client.post("/segment", json={"token": tok, "seed": seed})
    assert seg.status_code == 200 and seg.json()["mesh_size_mb"] < 6
    assert client.get(f"/slice/{tok}", params={"plane": "axial", "index": 200, "overlay": True}).status_code == 200
    mesh = client.get(f"/segment/{tok}/mesh.vtp")
    assert mesh.status_code == 200 and b"VTKFile" in mesh.content[:200]
    assert set(seg.json()['structures']) >= {'vessel'}
    for name in seg.json()['structures'] + ['reference_1']:
        assert client.get(f'/segment/{tok}/mesh/{name}.vtp').status_code == 200
    assert client.get(f'/segment/{tok}/mesh/nonsense.vtp').status_code == 404
    cmp_ = client.get("/compare-reference/008", params={"token": tok}).json()
    assert cmp_["results"][0]["computed"]
    assert client.get("/compare-reference/..%2Fetc", params={"token": tok}).status_code in (400, 404)
    assert client.delete(f"/session/{tok}").status_code == 200
    assert client.get(f"/probe/{tok}", params={"x": 1, "y": 1, "z": 1}).status_code == 404
