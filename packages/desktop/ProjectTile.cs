using System.Globalization;
using System.Windows.Data;
using System.Windows.Media;
using Team.Core;
namespace Team;

/// <summary>A stable, muted tile color per project so the list is scannable without labels.</summary>
public sealed class ProjectTile : IValueConverter
{
    static readonly Brush[] Palette = new[] { "#4F46E5", "#0F766E", "#C2410C", "#7C3AED", "#2563EB", "#BE123C", "#4D7C0F" }
        .Select(c => (Brush)new BrushConverter().ConvertFromString(c)!).ToArray();
    public object Convert(object value, Type targetType, object parameter, CultureInfo culture)
    {
        var key = value as string ?? "";
        var hash = 0; foreach (var c in key) hash = unchecked(hash * 31 + c);
        return Palette[(int)((uint)hash % Palette.Length)];
    }
    public object ConvertBack(object value, Type targetType, object parameter, CultureInfo culture) => Binding.DoNothing;
}

/// <summary>One message as shown: a time divider appears only where the conversation has a gap.</summary>
public sealed record MessageRow(Message Message, string? Divider)
{
    public string Body => Message.Body;
    public string Time => Message.Time;
    public bool IsDirect => Message.Audience == "direct";
    public string Audience => "仅 " + Message.RecipientName;
    /// <summary>Stored locally but not handed to any agent yet.</summary>
    public bool Undelivered => Message.DeliveryState == "stored_not_dispatched";
    public bool ShowDelivery { get; init; }
}
