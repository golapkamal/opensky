"""Exercise the actual portal callbacks without a desktop session or physical input."""
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class FakeGLibError(Exception):
    pass


gi = Mock()
gi.repository.GLib.Error = FakeGLibError
with patch.dict("sys.modules", {"gi": gi, "gi.repository": gi.repository}):
    portal = runpy.run_path(str(Path(__file__).parents[1] / "app/gnome-portal.py"))


class FrameTest(unittest.TestCase):
    def setUp(self):
        self.desktop = object.__new__(portal["Desktop"])
        self.desktop.sample = None
        self.desktop.origin = (0, 0)
        self.desktop.size = (2, 1)
        self.desktop.cursor = (1, 0)

    def push(self, pixels, meta=None):
        sample = Mock()
        caps = sample.get_caps().get_structure()
        caps.get_value.side_effect = {"width": 2, "height": 1}.get
        data = sample.get_buffer()
        data.get_size.return_value = len(pixels)
        data.extract_dup.return_value = pixels
        portal["GstVideo"].buffer_get_video_region_of_interest_meta_id.return_value = meta
        self.desktop.update(sample, 3)

    def test_cursor_only_update_preserves_pixels(self):
        self.push(b"")
        self.assertIsNone(self.desktop.sample)
        self.push(b"abcdefgh")
        self.push(b"", Mock(x=1, y=0))
        self.assertEqual(self.desktop.observed, 3)
        self.assertEqual(self.desktop.frame({})[1], b"abcdefgh")
        self.push(b"12345678")
        self.assertEqual(self.desktop.frame({})[1], b"12345678")

    def test_incomplete_frame_is_rejected(self):
        self.push(b"abc")
        with self.assertRaises(RuntimeError):
            self.desktop.frame({})


class PointerTest(unittest.TestCase):
    request = {"x": 320, "y": 100, "button": "left", "count": 1}

    def setUp(self):
        self.desktop = d = object.__new__(portal["Desktop"])
        d.cursor = (320, 100)
        d.observed = 1
        d.origin = (0, 0)
        d.size = (800, 600)
        d.node = 1
        d.stopping = False
        d.notify = Mock()
        d.activity = portal["Activity"]()
        self.done, self.fail = Mock(), Mock()
        self.time = 2
        clock = patch("time.monotonic", side_effect=lambda: self.time)
        clock.start()
        self.addCleanup(clock.stop)
        d.after_move(self.request, self.done, self.fail)
        self.check = portal["GLib"].timeout_add.call_args.args[1]
        d.notify.reset_mock()

    def sample(self, x, when):
        frame = Mock()
        frame.get_caps().get_structure().get_value.side_effect = {"width":800,"height":600}.get
        meta = None if x is None else Mock(x=x, y=100)
        portal["GstVideo"].buffer_get_video_region_of_interest_meta_id.return_value = meta
        self.desktop.update(frame, when)

    def test_delayed(self):
        self.sample(320, 1.99)
        self.assertTrue(self.check())
        self.done.assert_not_called()
        self.sample(320, 2.1)
        self.assertFalse(self.check())
        self.done.assert_called_once()
        self.desktop.click(self.request)
        self.assertEqual(self.desktop.notify.call_count, 2)

    def test_no_metadata(self):
        self.sample(None, 2.1)
        self.time = 2.4
        self.assertFalse(self.check())
        self.fail.assert_called_once()
        self.done.assert_not_called()
        with self.assertRaises(RuntimeError):
            self.desktop.click(self.request)
        self.desktop.notify.assert_not_called()

    def test_moved_after_confirmation(self):
        self.sample(320, 2.1)
        self.assertFalse(self.check())
        self.sample(321, 2.2)
        with self.assertRaises(RuntimeError):
            self.desktop.click(self.request)
        self.desktop.notify.assert_not_called()

    def test_stopped(self):
        self.desktop.stopping = True
        self.sample(320, 2.1)
        self.assertFalse(self.check())
        self.done.assert_not_called()
        with self.assertRaises(RuntimeError):
            self.desktop.click(self.request)
        self.desktop.notify.assert_not_called()


class KeyboardTest(unittest.TestCase):
    def setUp(self):
        self.gio = portal["Gio"]
        self.gio.reset_mock()
        self.gio.Settings.new.reset_mock()
        self.gio.SettingsSchemaSource.get_default.reset_mock()

    def make_bus(self, index=0, layouts=None, error=None):
        bus = Mock()

        def call_sync(_dest, _path, _iface, method, *_args):
            if error is not None:
                raise error
            reply = Mock()
            if method == "getLayout":
                reply.unpack.return_value = (index,)
            elif method == "getLayoutsList":
                reply.unpack.return_value = (layouts if layouts is not None else [],)
            else:
                raise AssertionError(f"unexpected method: {method}")
            return reply

        bus.call_sync.side_effect = call_sync
        return bus

    def make_desktop(self, keyboard):
        desktop = object.__new__(portal["Desktop"])
        desktop.keyboard = keyboard
        desktop.notify = Mock()
        return desktop

    def test_missing_gnome_schema_does_not_abort_and_pauses_typing(self):
        source = Mock()
        source.lookup.return_value = None
        self.gio.SettingsSchemaSource.get_default.return_value = source
        with patch.dict(os.environ, {"XDG_CURRENT_DESKTOP": "GNOME"}, clear=False):
            keyboard = portal["Keyboard"](self.make_bus())
        self.gio.Settings.new.assert_not_called()
        desktop = self.make_desktop(keyboard)
        for call in (
            lambda: desktop.typable({"text": "hello"}),
            lambda: desktop.type({"text": "hello"}),
            lambda: desktop.press({"keys": ["c"]}),
        ):
            with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                call()
        desktop.notify.assert_not_called()

    def test_plasma_reads_non_us_layout_and_kxkbrc_variant(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, "kxkbrc").write_text(
                "[Layout]\nUse=true\nLayoutList=us, br\nVariantList=dvorak, abnt2\n",
                encoding="utf-8",
            )
            bus = self.make_bus(
                index=1,
                layouts=[("us", "us", "English (US)"), ("br", "br", "Portuguese (Brazil)")],
            )
            maps = {
                ("br", "abnt2"): {"ç": (0x00E7, 39), "a": (0x0061, 30)},
                ("us", ""): {"c": (0x0063, 46)},
            }
            with (
                patch.dict(
                    os.environ,
                    {"XDG_CURRENT_DESKTOP": "KDE", "XDG_CONFIG_HOME": home},
                    clear=False,
                ),
                patch.dict(
                    portal["Keyboard"].layout.__globals__,
                    {"layout_keys": lambda layout, variant="": maps.get((layout, variant))},
                ),
            ):
                keyboard = portal["Keyboard"](bus)
                self.gio.Settings.new.assert_not_called()
                self.assertEqual(keyboard.text("ç"), [0x00E7])
                self.assertIsNone(keyboard.text("€"))
                self.assertEqual(keyboard.shortcut("c"), (46, True))

    def test_plasma_ignores_stale_kxkbrc_variants_when_use_is_false(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, "kxkbrc").write_text(
                "[Layout]\nUse=false\nLayoutList=de\nVariantList=neo\n",
                encoding="utf-8",
            )
            bus = self.make_bus(index=0, layouts=[("de", "de", "German")])
            seen = []

            def fake_layout_keys(layout, variant=""):
                seen.append((layout, variant))
                return {"ß": (0x00DF, 12)}

            with (
                patch.dict(
                    os.environ,
                    {"XDG_CURRENT_DESKTOP": "KDE", "XDG_CONFIG_HOME": home},
                    clear=False,
                ),
                patch.dict(
                    portal["Keyboard"].layout.__globals__,
                    {"layout_keys": fake_layout_keys},
                ),
            ):
                keyboard = portal["Keyboard"](bus)
                self.assertEqual(keyboard.text("ß"), [0x00DF])
                self.assertEqual(seen, [("de", "")])

    def test_plasma_conflicting_kxkbrc_order_pauses_instead_of_guessing(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, "kxkbrc").write_text(
                "[Layout]\nUse=true\nLayoutList=de,us\nVariantList=neo,dvorak\n",
                encoding="utf-8",
            )
            bus = self.make_bus(
                index=0,
                layouts=[("us", "us", "English (US)"), ("de", "de", "German")],
            )
            with (
                patch.dict(
                    os.environ,
                    {"XDG_CURRENT_DESKTOP": "KDE", "XDG_CONFIG_HOME": home},
                    clear=False,
                ),
                patch.dict(
                    portal["Keyboard"].layout.__globals__,
                    {"layout_keys": lambda layout, variant="": {"a": (97, 30)}},
                ),
            ):
                keyboard = portal["Keyboard"](bus)
                desktop = self.make_desktop(keyboard)
                for call in (
                    lambda: desktop.typable({"text": "a"}),
                    lambda: desktop.type({"text": "a"}),
                    lambda: desktop.press({"keys": ["a"]}),
                ):
                    with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                        call()
                desktop.notify.assert_not_called()

    def test_plasma_duplicate_layout_names_reconcile_or_pause(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, "kxkbrc").write_text(
                "[Layout]\nUse=true\nLayoutList=us,us\nVariantList=dvorak,intl\n",
                encoding="utf-8",
            )
            seen = []

            def fake_layout_keys(layout, variant=""):
                seen.append((layout, variant))
                return {"a": (97, 30)}

            layouts = [
                ("us", "us", "English (Dvorak)"),
                ("us", "us", "English (US, intl.)"),
            ]
            with (
                patch.dict(
                    os.environ,
                    {"XDG_CURRENT_DESKTOP": "KDE", "XDG_CONFIG_HOME": home},
                    clear=False,
                ),
                patch.dict(
                    portal["Keyboard"].layout.__globals__,
                    {"layout_keys": fake_layout_keys},
                ),
            ):
                kb0 = portal["Keyboard"](self.make_bus(index=0, layouts=layouts))
                kb1 = portal["Keyboard"](self.make_bus(index=1, layouts=layouts))
                self.assertEqual(kb0.text("a"), [97])
                self.assertEqual(kb1.text("a"), [97])
                self.assertEqual(seen, [("us", "dvorak"), ("us", "intl")])

            for label, content in (
                ("truncated variants", "[Layout]\nUse=true\nLayoutList=us,us\nVariantList=dvorak\n"),
                ("missing variants", "[Layout]\nUse=true\nLayoutList=us,us\n"),
                ("use false with duplicates", "[Layout]\nUse=false\nLayoutList=us,us\nVariantList=dvorak,intl\n"),
                ("no kxkbrc with duplicates", None),
            ):
                with self.subTest(label):
                    cfg = Path(home, "kxkbrc")
                    if content is None:
                        cfg.unlink(missing_ok=True)
                    else:
                        cfg.write_text(content, encoding="utf-8")
                    with (
                        patch.dict(
                            os.environ,
                            {"XDG_CURRENT_DESKTOP": "KDE", "XDG_CONFIG_HOME": home},
                            clear=False,
                        ),
                        patch.dict(
                            portal["Keyboard"].layout.__globals__,
                            {"layout_keys": lambda layout, variant="": {"a": (97, 30)}},
                        ),
                    ):
                        desktop = self.make_desktop(
                            portal["Keyboard"](self.make_bus(index=0, layouts=layouts))
                        )
                        with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                            desktop.type({"text": "a"})
                        desktop.notify.assert_not_called()

    def test_gnome_empty_sources_pauses_typing_and_shortcuts(self):
        source = Mock()
        source.lookup.return_value = object()
        self.gio.SettingsSchemaSource.get_default.return_value = source
        settings = Mock()
        settings.get_value.side_effect = lambda _key: Mock(
            unpack=Mock(return_value=[])
        )
        self.gio.Settings.new.return_value = settings
        with (
            patch.dict(os.environ, {"XDG_CURRENT_DESKTOP": "ubuntu:GNOME"}, clear=False),
            patch.dict(
                portal["Keyboard"].layout.__globals__,
                {"layout_keys": lambda layout, variant="": {"a": (97, 30), "c": (99, 46)}},
            ),
        ):
            desktop = self.make_desktop(portal["Keyboard"](self.make_bus()))
            for call in (
                lambda: desktop.typable({"text": "a"}),
                lambda: desktop.type({"text": "a"}),
                lambda: desktop.press({"keys": ["c"]}),
            ):
                with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                    call()
            desktop.notify.assert_not_called()

    def test_plasma_unknown_or_unavailable_layout_pauses_instead_of_guessing_us(self):
        cases = [
            ("dbus error", self.make_bus(error=FakeGLibError("org.kde.keyboard unavailable"))),
            ("empty list", self.make_bus(index=0, layouts=[])),
            ("out of range", self.make_bus(index=2, layouts=[("de", "de", "German")])),
            ("empty name", self.make_bus(index=0, layouts=[("", "", "")])),
            ("unknown xkb layout", self.make_bus(index=0, layouts=[("zz_unknown", "zz", "Unknown")])),
        ]
        with tempfile.TemporaryDirectory() as home:
            for label, bus in cases:
                with self.subTest(label):
                    with (
                        patch.dict(
                            os.environ,
                            {"XDG_CURRENT_DESKTOP": "KDE", "XDG_CONFIG_HOME": home},
                            clear=False,
                        ),
                        patch.dict(
                            portal["Keyboard"].layout.__globals__,
                            {"layout_keys": lambda layout, variant="": None if layout == "zz_unknown" else {"a": (97, 30)}},
                        ),
                    ):
                        keyboard = portal["Keyboard"](bus)
                        desktop = self.make_desktop(keyboard)
                        with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                            desktop.typable({"text": "a"})
                        with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                            desktop.type({"text": "a"})
                        with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                            desktop.press({"keys": ["a"]})
                        desktop.notify.assert_not_called()

    def test_gnome_unknown_xkb_layout_pauses_typing(self):
        source = Mock()
        source.lookup.return_value = object()
        self.gio.SettingsSchemaSource.get_default.return_value = source
        settings = Mock()
        settings.get_value.side_effect = lambda key: Mock(
            unpack=Mock(return_value=[("xkb", "zz_unknown")] if key == "sources" else [])
        )
        self.gio.Settings.new.return_value = settings
        with (
            patch.dict(os.environ, {"XDG_CURRENT_DESKTOP": "ubuntu:GNOME"}, clear=False),
            patch.dict(
                portal["Keyboard"].layout.__globals__,
                {"layout_keys": lambda layout, variant="": None},
            ),
        ):
            keyboard = portal["Keyboard"](self.make_bus())
            desktop = self.make_desktop(keyboard)
            with self.assertRaisesRegex(RuntimeError, "keyboard layout"):
                desktop.type({"text": "a"})
            desktop.notify.assert_not_called()

    def test_gnome_ime_source_falls_back_to_paste(self):
        source = Mock()
        source.lookup.return_value = object()
        self.gio.SettingsSchemaSource.get_default.return_value = source
        settings = Mock()
        settings.get_value.side_effect = lambda key: Mock(
            unpack=Mock(
                return_value=[("ibus", "libpinyin")] if key == "sources" else []
            )
        )
        self.gio.Settings.new.return_value = settings
        with patch.dict(os.environ, {"XDG_CURRENT_DESKTOP": "ubuntu:GNOME"}, clear=False):
            keyboard = portal["Keyboard"](self.make_bus())
            self.assertIsNone(keyboard.text("hello"))


if __name__ == "__main__":
    unittest.main()
