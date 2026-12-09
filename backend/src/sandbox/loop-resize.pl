# Written by Loop (backend/src/sandbox/loop-resize.pl); passes terminal
# resizes on to the session's programs.
#
# Some sandboxed runtimes (gVisor) change a session's terminal size on attach
# without SIGWINCH: the terminal comes from outside the sandbox, and only a
# size set from inside it is signalled. Full-screen programs (the agent CLIs,
# editors) would keep drawing at the old size. So this reads the terminal's
# size every quarter second and, when it changes, sends SIGWINCH to the
# terminal's foreground process group. Where the kernel already signals, the
# extra signal changes nothing.
#
# Perl, because a check must start no process: under gVisor a shell loop
# running stty twice a second kept about 17 millicores busy, this nothing
# measurable. Node can't do it: it reopens a terminal by its name, which
# under gVisor reaches a terminal whose size never changes.
#
# Usage: perl loop-resize.pl <pid of the session's command>. Ends with it.
use strict;
use warnings;

my $pid = shift or exit 0;
my $TIOCGWINSZ = 0x5413;

# Its terminal, opened anew through /proc: the session's own, under any runtime.
open(my $tty, '<', "/proc/$pid/fd/0") or exit 0;

# The terminal's foreground process group: tpgid in /proc/<pid>/stat, the 6th
# field after the command name and its ") " (the name may hold both).
sub foreground {
  open(my $f, '<', "/proc/$pid/stat") or return 0;
  my $stat = <$f>;
  close $f;
  return 0 unless defined $stat && $stat =~ /^.*\) (.*)$/s;
  my @fields = split / /, $1;
  return $fields[5] // 0;
}

my $last;
while (kill 0, $pid) {
  my $buf = "\0" x 8;
  if (ioctl($tty, $TIOCGWINSZ, $buf)) {
    # Rows and columns only: Perl grows the buffer, and the rest is whatever.
    my $size = join 'x', unpack('S2', $buf);
    if (defined $last && $size ne $last) {
      my $pg = foreground();
      kill 'WINCH', -$pg if $pg > 0;
    }
    $last = $size;
  }
  select(undef, undef, undef, 0.25);
}
