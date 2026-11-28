from importlib.metadata import version

from timed_dataserver import __version__


def test_dataserver_package_is_importable() -> None:
    assert __version__ == version("timed-dataserver")
