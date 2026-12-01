using System.Globalization;
using System.Windows.Data;
using System.Windows.Media;
using Team.Core;
namespace Team;

/// <summary>A stable, muted tile color per project so the list is scannable without labels.</summary>
public sealed class ProjectTile : IValueConverter
{
    static readonly Brush[] Palette = new[] { "#5B5BA6", "#3F8F7A", "#B8733D", "#8A5BA6", "#3A7CC0", "#A6545B", "#5E7D3A" }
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
