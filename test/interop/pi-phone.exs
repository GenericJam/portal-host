# The phone's side of the pi interop check, run in a portal checkout:
#
#     MIX_ENV=test mix run --no-start <portal-host>/test/interop/pi-phone.exs <dir>
#
# <dir> holds the pairing code the host printed (code.txt). Portal's own clients do what a phone does:
# Portal.Collab.MacDirectory lists the computer and resumes the saved pi
# session, then Portal.Collab.Session joins it as it joins an omp session:
# the snapshot renders, a prompt comes back answered, a slash command runs
# (and pi's own is refused), a run is aborted (a slash command sent while it
# streamed is dropped with it), a confirm the session asks is answered from the phone. Last, a new pi
# session started from the phone shows up shared. Exits 1 at the first failure.

{:ok, _} = Application.ensure_all_started([:crypto, :ssl, :websockex])

alias Portal.Collab.Directory
alias Portal.Collab.Link
alias Portal.Collab.MacDirectory
alias Portal.Collab.Session

[dir] = System.argv()

# Portal keeps what a phone saves (session links among it) in its secure store, which
# for host runs is the portal checkout's tmp/secure_store: this check's goes in <dir>,
# removed with it, so the portal checkout and its own tests never see it.
Application.put_env(:mob_secure_store, :dir, Path.join(dir, "secure_store"))

defmodule PiInterop do
  def fail!(text) do
    IO.puts(:stderr, "FAIL: " <> text)
    System.halt(1)
  end

  def ok(text), do: IO.puts("ok: " <> text)

  def listing(room, check, what, ms \\ 30_000) do
    deadline = System.monotonic_time(:millisecond) + ms
    wait(room, check, what, deadline)
  end

  defp wait(room, check, what, deadline) do
    left = deadline - System.monotonic_time(:millisecond)

    receive do
      {:mac_directory, ^room, {:ok, listing}} ->
        if check.(listing), do: listing, else: wait(room, check, what, deadline)

      {:mac_directory, ^room, _other} ->
        wait(room, check, what, deadline)
    after
      max(left, 0) -> fail!("no listing with #{what}")
    end
  end

  # Polls the session until `check` holds on its snapshot and info.
  def until(session, check, what, ms \\ 30_000) do
    deadline = System.monotonic_time(:millisecond) + ms
    poll(session, check, what, deadline)
  end

  defp poll(session, check, what, deadline) do
    snap = Session.snapshot(session)
    info = Session.info(session)

    cond do
      check.(snap, info) ->
        {snap, info}

      System.monotonic_time(:millisecond) > deadline ->
        fail!("#{what}; the phone has: #{inspect(info, limit: 20)} #{shown(snap) |> String.slice(-600, 600)}")

      true ->
        Process.sleep(100)
        poll(session, check, what, deadline)
    end
  end

  def shown(snap), do: JSON.encode!(snap.entries)
end

code = dir |> Path.join("code.txt") |> File.read!() |> String.trim()
{:ok, pairing} = Directory.from_text(code)
room = pairing.link.room_id
{:ok, client} = MacDirectory.start_link({pairing, self(), [retry: 1_000]})

first =
  PiInterop.listing(room, fn l -> Enum.any?(l.stopped, &(&1.agent == "pi")) end, "a saved pi session")

if first.agents != ["pi"], do: PiInterop.fail!("agents #{inspect(first.agents)}")
[folder | _] = first.folders
saved = Enum.find(first.stopped, &(&1.agent == "pi"))
if saved.title != "Saved pi question", do: PiInterop.fail!("saved title #{inspect(saved.title)}")
PiInterop.ok("the listing offers the saved pi session (agents: pi)")

MacDirectory.resume(client, saved.sid)

shared =
  PiInterop.listing(
    room,
    fn l -> Enum.any?(l.sessions, &(&1.sid == saved.sid)) end,
    "the resumed pi session shared",
    60_000
  )

session_entry = Enum.find(shared.sessions, &(&1.sid == saved.sid))
if session_entry.agent != "pi", do: PiInterop.fail!("agent #{inspect(session_entry.agent)}")
if not Link.writable?(session_entry.link), do: PiInterop.fail!("the pi session's link can't prompt")
PiInterop.ok("the host started pi headless; it shares itself with a control link")

{:ok, session} = Session.start_link(link: session_entry.link, name: "Interop phone")
:ok = Session.subscribe(session)

PiInterop.until(
  session,
  fn snap, info ->
    info.phase == :live and PiInterop.shown(snap) =~ "Saved pi question" and
      PiInterop.shown(snap) =~ "Echo: Saved pi question"
  end,
  "the snapshot with the saved conversation"
)

PiInterop.ok("snapshot renders the saved conversation")

:ok = Session.prompt(session, "hello from the phone")

PiInterop.until(
  session,
  fn snap, _ -> PiInterop.shown(snap) =~ "Echo: hello from the phone" and snap.status == :idle end,
  "the prompt answered"
)

PiInterop.ok("a prompt round-trips: the reply streams back and the run ends")

:ok = Session.prompt(session, "/portal-test-cmd hi")

PiInterop.until(
  session,
  fn snap, _ ->
    shown = PiInterop.shown(snap)
    shown =~ "Echo: Command said hi" and not (shown =~ "Echo: /portal-test-cmd") and snap.status == :idle
  end,
  "the slash command run"
)

:ok = Session.prompt(session, "/model")

PiInterop.until(
  session,
  fn snap, _ -> PiInterop.shown(snap) =~ "/model is one of pi's own commands: it only runs in pi's terminal." end,
  "pi's own command refused"
)

PiInterop.ok("a slash command runs as one in pi (an extension's); pi's own (/model) is refused with a notice")

:ok = Session.prompt(session, "long")
PiInterop.until(session, fn snap, _ -> snap.status == :running and snap.streaming not in [nil, ""] end, "the long reply streaming")
:ok = Session.prompt(session, "/portal-test-cmd later")
:ok = Session.stop(session)

PiInterop.until(
  session,
  fn snap, _ ->
    shown = PiInterop.shown(snap)

    snap.status == :idle and shown =~ "aborted" and
      shown =~ "/portal-test-cmd runs when pi's current run ends." and
      shown =~ "/portal-test-cmd didn't run: the run it waited for was stopped."
  end,
  "the run aborted, and the slash command sent while it streamed dropped",
  30_000
)

PiInterop.ok("abort stops the run; a slash command sent while it streamed waited, and is dropped with it")

:ok = Session.prompt(session, "ask me")

{_, info} =
  PiInterop.until(session, fn _, info -> Enum.any?(info.questions, &(&1["title"] =~ "Proceed?")) end, "the confirm question")

question = Enum.find(info.questions, &(&1["title"] =~ "Proceed?"))
labels = Enum.map(question["options"], & &1["value"])
if labels != ["Yes", "No"], do: PiInterop.fail!("confirm options #{inspect(labels)}")
:ok = Session.answer(session, question["reqId"], "Yes")

PiInterop.until(
  session,
  fn snap, info -> PiInterop.shown(snap) =~ "Confirm answered: true" and info.questions == [] end,
  "the confirm answered from the phone"
)

PiInterop.ok("a confirm the session asks is answered from the phone")

if PiInterop.shown(Session.snapshot(session)) =~ "Command said later",
  do: PiInterop.fail!("the slash command dropped with the aborted run ran after all")

sid = "0b6f5d1e-1111-4222-8333-#{:rand.uniform(899_999_999_999) + 100_000_000_000}"
MacDirectory.new_session(client, sid, folder.path, "hello new", "pi")

PiInterop.listing(
  room,
  fn l -> Enum.any?(l.sessions, &(&1.sid == sid and &1.agent == "pi")) end,
  "the new pi session shared",
  60_000
)

PiInterop.ok("a new pi session started from the phone shares itself")

Session.leave(session)
MacDirectory.stop(client)
IO.puts("PI INTEROP OK")
