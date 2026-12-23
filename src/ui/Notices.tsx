import { useStore } from "./state";

/** What every page that touches the data must say: it cannot be saved, some could not be read, a change can be undone. */
export function Notices() {
  const { saved, preserved, keptUnder, undoText, undo } = useStore();
  return (
    <>
      {!saved && (
        <p className="banner warn" role="alert">
          Changes cannot be saved in this browser (storage is full or blocked). Export a backup from Settings.
        </p>
      )}
      {preserved && (
        <p className="banner warn" role="alert">
          {preserved === "all"
            ? "Data saved earlier in this browser could not be read, so slotmatch started empty."
            : "Some of the data saved earlier in this browser could not be read and was left out."}{" "}
          The old data was kept in localStorage under “{keptUnder}”.
        </p>
      )}
      {undoText && (
        <p className="banner ok" role="status">
          {undoText}{" "}
          <button className="link" onClick={undo}>
            Undo
          </button>
        </p>
      )}
    </>
  );
}
